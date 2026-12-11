/* SPDX-License-Identifier: MIT */
/* Read sample descriptions without reading the movie's media payload. */
#include "nexus_catalog.h"
#include <string.h>

struct box { uint64_t body, end; unsigned char type[4]; };
struct probe { const struct nx_reader *r; unsigned boxes, video, audio; };

static unsigned u16(const unsigned char *p) { return p[0]*256u+p[1]; }
static uint32_t u32(const unsigned char *p) { return ((uint32_t)u16(p)<<16)|u16(p+2); }

static int box_at(struct probe *p, uint64_t at, uint64_t end, struct box *box)
{
    unsigned char h[8];
    uint64_t size;
    if (++p->boxes>32768 || end-at<8 || p->r->read_at(p->r->context,at,h,8)) return 0;
    size=u32(h); memcpy(box->type,h+4,4); box->body=at+8;
    if (size==1) {
        if (end-at<16 || p->r->read_at(p->r->context,at+8,h,8)) return 0;
        size=((uint64_t)u32(h)<<32)|u32(h+4); box->body+=8;
    } else if (!size) size=end-at;
    if (size<box->body-at || size>end-at) return 0;
    box->end=at+size;
    return 1;
}

static int descriptor(const unsigned char **cursor, const unsigned char *end,
                      unsigned tag, const unsigned char **limit)
{
    const unsigned char *s=*cursor;
    unsigned i,n=0;
    if (s==end || *s++!=tag) return 0;
    for (i=0;i<4 && s<end;i++) {
        unsigned v=*s++;
        n=n*128+(v&127);
        if (!(v&128)) {
            if ((size_t)(end-s)<n) return 0;
            *cursor=s; *limit=s+n; return 1;
        }
    }
    return 0;
}

static int supported_esds(const unsigned char *s, const unsigned char *end, int video)
{
    const unsigned char *limit;
    unsigned flags;
    if (!descriptor(&s,end,3,&limit) || limit-s<3) return 0;
    flags=s[2]; s+=3;
    if (flags&128) { if (limit-s<2) return 0; s+=2; }
    if (flags&64) { if (s==limit || limit-s-1<s[0]) return 0; s+=1+s[0]; }
    if (flags&32) { if (limit-s<2) return 0; s+=2; }
    if (!descriptor(&s,limit,4,&end) || end-s<13) return 0;
    if (video) return s[0]==0x20 && (s[1]>>2)==4;
    if ((s[0]!=0x40 && s[0]!=0x67) || (s[1]>>2)!=5) return 0;
    s+=13;
    if (!descriptor(&s,end,5,&limit) || limit-s<2) return 0;
    return (s[0]>>3)==2 && (s[0]&7)!=7 && ((s[1]>>3)&15)>=1 && ((s[1]>>3)&15)<=2;
}

static int sample(struct probe *p,const struct box *entry,int video)
{
    unsigned char data[512];
    unsigned fixed=video?78:28;
    uint64_t at;
    if (memcmp(entry->type,video?"mp4v":"mp4a",4) || entry->end-entry->body<fixed ||
        p->r->read_at(p->r->context,entry->body,data,fixed)) return 0;
    if (video) {
        unsigned w=u16(data+24),h=u16(data+26);
        if (!w || !h || w*h>720u*576u) return 0;
    } else if (u16(data+8)!=0) return 0;
    for (at=entry->body+fixed;at<entry->end;) {
        struct box b;
        if (!box_at(p,at,entry->end,&b)) return 0;
        if (!memcmp(b.type,"esds",4)) {
            size_t n=(size_t)(b.end-b.body);
            if (b.end-b.body>sizeof(data) || n<6 || p->r->read_at(p->r->context,b.body,data,n)) return 0;
            return supported_esds(data+4,data+n,video);
        }
        at=b.end;
    }
    return 0;
}

static int child(struct probe *p,const struct box *parent,const char *type,struct box *found)
{
    uint64_t at=parent->body;
    while (at<parent->end) {
        if (!box_at(p,at,parent->end,found)) return 0;
        if (!memcmp(found->type,type,4)) return 1;
        at=found->end;
    }
    return 0;
}

int nx_movie_supported(const struct nx_reader *reader)
{
    struct probe p;
    struct box file,moov;
    uint64_t at;
    memset(&p,0,sizeof(p)); p.r=reader; file.body=0; file.end=reader->size;
    if (!child(&p,&file,"moov",&moov)) return 0;
    for (at=moov.body;at<moov.end;) {
        struct box track,media,handler,minf,table,desc,entry;
        unsigned char h[12]; int video;
        if (!box_at(&p,at,moov.end,&track)) return 0;
        at=track.end;
        if (memcmp(track.type,"trak",4)) continue;
        if (!child(&p,&track,"mdia",&media) || !child(&p,&media,"hdlr",&handler) ||
            handler.end-handler.body<12 || reader->read_at(reader->context,handler.body,h,12)) return 0;
        video=!memcmp(h+8,"vide",4);
        if (!video && memcmp(h+8,"soun",4)) continue;
        if (!child(&p,&media,"minf",&minf) || !child(&p,&minf,"stbl",&table) ||
            !child(&p,&table,"stsd",&desc) || desc.end-desc.body<8 ||
            reader->read_at(reader->context,desc.body,h,8) || u32(h+4)!=1 ||
            !box_at(&p,desc.body+8,desc.end,&entry) || !sample(&p,&entry,video)) return 0;
        if (video) p.video++; else p.audio++;
    }
    return p.video==1 && p.audio<=1;
}

/* Read the movie header on the presentation timeline, including 64-bit mvhd. */
int nx_movie_duration(const struct nx_reader *reader)
{
    struct probe p;
    struct box file, moov, header;
    unsigned char data[32];
    uint32_t scale;
    uint64_t ticks;
    memset(&p,0,sizeof(p)); p.r=reader; file.body=0; file.end=reader->size;
    if (!child(&p, &file, "moov", &moov) || !child(&p, &moov, "mvhd", &header) ||
        header.end - header.body < 20 || reader->read_at(reader->context, header.body, data, 20))
        return -1;
    if (data[0] == 0) {
        scale = u32(data+12);
        ticks = u32(data+16);
        if (ticks == 0xffffffffu) return -1;
    } else if (data[0] == 1) {
        if (header.end-header.body < 32 || reader->read_at(reader->context, header.body+20, data+20, 12)) return -1;
        scale = u32(data+20);
        ticks = ((uint64_t)u32(data+24)<<32) | u32(data+28);
        if (ticks == ~(uint64_t)0) return -1;
    } else return -1;
    if (!scale || ticks/scale > 0x7fffffffu) return -1;
    return (int)(ticks/scale);
}
