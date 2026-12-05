import assert from "node:assert/strict";
import { test } from "node:test";
import { checkForUpdates as checkConfiguredUpdates, checkRepositoryForUpdates, isNewerVersion } from "./update.service";
import PackageInfo from "../../package.json";

const repository = "dnunezx/OrbitPS2-Manager-LUNA-edition";
// These fixtures describe stable releases independently of the packaged build channel.
const CURRENT = "1.2.3";
const checkForUpdates = () => checkRepositoryForUpdates(repository, CURRENT);

test("the LUNA fork keeps automatic update checks disabled", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Update checks must remain disabled"); };
  try {
    assert.deepEqual(await checkConfiguredUpdates(), { updateAvailable: false, currentVersion: PackageInfo.version });
  } finally {
    globalThis.fetch = original;
  }
});

/** A version strictly newer than CURRENT, for "update available" fixtures. */
function nextVersion(version: string): string {
  const parts = version.split(".").map(Number);
  parts[parts.length - 1] += 1;
  return parts.join(".");
}

const NEXT = nextVersion(CURRENT);

function release(tag: string, extra: { draft?: boolean; name?: string } = {}) {
  return {
    tag_name: tag,
    name: extra.name ?? tag,
    html_url: `https://github.com/${repository}/releases/tag/${tag}`,
    draft: extra.draft ?? false,
  };
}

async function withReleases(
  body: unknown,
  run: () => Promise<void>,
  response: { ok?: boolean; status?: number } = {}
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    ({
      ok: response.ok ?? true,
      status: response.status ?? 200,
      json: async () => body,
    }) as Response;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

test("a nightly prerelease channel does not hide the stable release behind it", async () => {
  await withReleases([release(`v${NEXT}-nightly.1`), release(`v${CURRENT}`)], async () => {
    const result = await checkForUpdates();
    assert.equal(result.latestVersion, CURRENT);
    assert.equal(result.updateAvailable, false);
  });
});

test("a rolling nightly release does not hide the stable release behind it", async () => {
  let requested = "";
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    requested = String(input);
    return {
      ok: true,
      status: 200,
      json: async () => [release("nightly"), release(`v${NEXT}`, { name: NEXT })],
    } as Response;
  };
  try {
    const result = await checkForUpdates();
    assert.equal(requested, `https://api.github.com/repos/${repository}/releases?per_page=10`);
    assert.equal(result.updateAvailable, true);
    assert.equal(result.latestVersion, NEXT);
    assert.equal(result.releaseName, NEXT);
    assert.equal(
      result.releaseUrl,
      `https://github.com/${repository}/releases/tag/v${NEXT}`
    );
    assert.equal(result.currentVersion, CURRENT);
    assert.equal(result.error, undefined);
  } finally {
    globalThis.fetch = original;
  }
});

test("the same stable version behind a nightly tag is not an update", async () => {
  await withReleases([release("vNightly"), release(`v${CURRENT}`, { name: "" })], async () => {
    const result = await checkForUpdates();
    assert.equal(result.updateAvailable, false);
    assert.equal(result.latestVersion, CURRENT);
    assert.equal(result.releaseName, `v${CURRENT}`);
  });
});

test("nightly-rc is ignored the same way shipped clients already ignore rc tags", async () => {
  await withReleases([release("nightly-rc"), release(`v${NEXT}`)], async () => {
    const result = await checkForUpdates();
    assert.equal(result.latestVersion, NEXT);
    assert.equal(result.updateAvailable, true);
  });
});

test("drafts and the other prerelease channels are skipped", async () => {
  await withReleases(
    [
      release("v9.0.0", { draft: true }),
      release(`v${NEXT}-alpha.1`),
      release(`v${NEXT}-beta.1`),
      release(`v${NEXT}-rc.1`),
      release(`v${NEXT}-release-candidate.1`),
      release(`v${NEXT}-indev.1`),
      release(`v${CURRENT}`),
    ],
    async () => {
      const result = await checkForUpdates();
      assert.equal(result.latestVersion, CURRENT);
      assert.equal(result.updateAvailable, false);
    }
  );
});

test("no published release means there is nothing to install", async () => {
  await withReleases([release("nightly", { draft: true })], async () => {
    const result = await checkForUpdates();
    assert.deepEqual(result, { updateAvailable: false, currentVersion: CURRENT });
  });
});

test("a GitHub error is reported and offers no update", async () => {
  await withReleases([], async () => {
    const result = await checkForUpdates();
    assert.equal(result.updateAvailable, false);
    assert.equal(result.currentVersion, CURRENT);
    assert.equal(result.error, "GitHub responded with 403");
  }, { ok: false, status: 403 });
});

test("a network failure is reported and offers no update", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("network down");
  };
  try {
    const result = await checkForUpdates();
    assert.equal(result.updateAvailable, false);
    assert.equal(result.error, "network down");
  } finally {
    globalThis.fetch = original;
  }
});

test("a non-Error failure is still reported", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw "offline";
  };
  try {
    const result = await checkForUpdates();
    assert.equal(result.error, "offline");
  } finally {
    globalThis.fetch = original;
  }
});

test("isNewerVersion compares the numeric core, then the prerelease", () => {
  assert.equal(isNewerVersion("2.0.0", "1.3.1"), true);
  assert.equal(isNewerVersion("1.2.0", "1.3.1"), false);
  assert.equal(isNewerVersion("1.3.2", "1.3.1"), true);
  assert.equal(isNewerVersion("1.3.0", "1.3.1"), false);
  assert.equal(isNewerVersion("v1.3.1", "1.3.1"), false);
  assert.equal(isNewerVersion("1.4", "1.3.9"), true);
  assert.equal(isNewerVersion("1.3.foo", "1.3.0"), false);
  assert.equal(isNewerVersion("1.3.1", "1.3.1-beta.1"), true);
  assert.equal(isNewerVersion("1.3.1-zzz", "1.3.1"), false);
  assert.equal(isNewerVersion("1.3.1-rc.2", "1.3.1-rc.1"), true);
  assert.equal(isNewerVersion("1.3.1-rc.1", "1.3.1-rc.2"), false);
  assert.equal(isNewerVersion("v1.3.1-beta.1", "1.3.1-beta.1"), false);
});
