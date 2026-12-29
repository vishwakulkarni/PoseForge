/**
 * The bundled family, couple and baby workflows, seeded into a temporary
 * database and run through the real API with a fake image engine.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const sharp = require("sharp");

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "poseforge-example-runs-"));
process.env.DATABASE_MODE = "pglite";
process.env.PGLITE_DATA_DIR = dataDir;
delete process.env.HOST;

const { createApplication } = require("../server");
const { runMigrations } = require("../db/migrate");
const { pool } = require("../db/pool");
const engines = require("../engines");
const storage = require("../lib/storage");
const { seedExampleProjects } = require("../lib/exampleProjects");

const ENGINE = "test-example-image";
const DEMO = path.join(__dirname, "..", "web", "public", "demo");
const SEED = path.join(storage.STORAGE_ROOT, "pose-library", "seed");
const FAMILY = path.join(DEMO, "nri-family-american-poses", "indian-family-identity.png");
const WOMAN = path.join(SEED, "female-athletic-stance.png");
const MAN = path.join(SEED, "male-editorial-lean.png");
const BABY = path.join(DEMO, "baby-running", "img-01.jpg");

// What each scene must send: words from its own prompt, and its images in order.
const WORKFLOWS = {
  "Example: family day out": {
    "generator-park-walk": { prompt: /skips between them[\s\S]*leafy park/, images: [FAMILY, path.join(DEMO, "nri-family-american-poses", "american-pose-01-walking.png")] },
    "generator-picnic": { prompt: /checked picnic blanket/, images: [FAMILY] },
    "generator-beach-portrait": { prompt: /quiet beach at golden hour/, images: [FAMILY, path.join(SEED, "group-family-beach.png")] },
  },
  "Example: couple story": {
    "generator-holding-hands": { prompt: /inner hands clasped/, images: [WOMAN, MAN, path.join(SEED, "couple-hand-hold.png")] },
    "generator-piggyback": { prompt: /carries the woman piggyback/, images: [WOMAN, MAN] },
    "generator-cozy-cafe": { prompt: /cozy cafe on a rainy afternoon/, images: [WOMAN, MAN] },
  },
  "Example: baby milestones": {
    "generator-first-birthday": { prompt: /paper party hat/, images: [BABY] },
    "generator-playing-with-blocks": { prompt: /red wooden block/, images: [BABY] },
    "generator-story-time": { prompt: /open picture book/, images: [BABY] },
  },
};

let received = [];
let failWhen = null;
let app;
let baseUrl;

const fakeEngine = {
  key: ENGINE,
  label: "Test example engine",
  models: [{ id: "test-model", label: "Test model" }],
  capabilities: { freeform: true, textToImage: true, maxReferenceImages: 6 },
  // The settings of the engine the examples ship with, so theirs are checked too.
  imageSettings: engines.advancedRegistry.codex.imageSettings,
  async isReady() { return { ready: true }; },
  async generateFreeform({ prompt, model, referencePaths, outputPath, outputSettings }) {
    received.push({ prompt, model, referencePaths, outputSettings });
    if (failWhen?.test(prompt)) throw new Error("Simulated engine failure");
    await sharp({ create: { width: 32, height: 40, channels: 3, background: "#f5a742" } }).png().toFile(outputPath);
    return {};
  },
};

async function api(route, { method = "GET", body, status = 200 } = {}) {
  const response = await fetch(`${baseUrl}/api/advanced-studio-projects${route}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const json = await response.json();
  assert.equal(response.status, status, JSON.stringify(json));
  return json;
}

/** Points the seeded project's generators at the fake engine and runs it all. */
async function runExample(name) {
  const { projects } = await api("/");
  const matches = projects.filter((project) => project.name === name);
  assert.equal(matches.length, 1, `${name} is seeded once`);
  const { id } = matches[0];

  const project = await api(`/${id}`);
  const document = structuredClone(project.document);
  for (const node of document.nodes) {
    if (node.type === "imageGenerator") Object.assign(node.data, { engine: ENGINE, model: "test-model" });
  }
  const saved = await api(`/${id}`, { method: "PUT", body: { expectedRevision: project.revision, document } });
  assert.deepEqual(saved.warnings, []);

  received = [];
  const { runId } = await api(`/${id}/run`, { method: "POST", body: {}, status: 202 });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const run = await api(`/${id}/runs/${runId}`);
    if (["completed", "partial", "failed"].includes(run.status)) return { run, document: (await api(`/${id}`)).document };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${name} did not finish`);
}

// References are re-encoded as PNG for the engine, so compare pixels, not bytes.
const pixels = (file) => sharp(file).rotate().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
async function assertSameImage(actual, expected, message) {
  const [a, b] = await Promise.all([pixels(actual), pixels(expected)]);
  assert.deepEqual([a.info.width, a.info.height, a.info.channels], [b.info.width, b.info.height, b.info.channels], message);
  assert.ok(a.data.equals(b.data), message);
}

test.before(async () => {
  await runMigrations();
  await seedExampleProjects();
  engines.advancedRegistry[ENGINE] = fakeEngine;
  app = http.createServer(createApplication((req, res) => res.status(404).end()));
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${app.address().port}`;
});

test.after(async () => {
  delete engines.advancedRegistry[ENGINE];
  if (app) await new Promise((resolve) => app.close(resolve));
  // Seeding and running write into the real storage root; leave none behind.
  const ids = async (sql) => (await pool.query(sql)).rows.map((row) => row.id);
  const targets = [
    ...(await ids("SELECT id FROM studio_projects WHERE workspace = 'advanced'")).map((id) => path.join("advanced", id)),
    ...(await ids("SELECT DISTINCT character_id AS id FROM character_photos")).map((id) => path.join("characters", id)),
    ...(await ids("SELECT id FROM generations")).map((id) => path.join("generations", id)),
    ...(await ids("SELECT file_path AS id FROM pose_references WHERE category = 'Example' AND file_path IS NOT NULL")),
  ];
  for (const target of targets) fs.rmSync(storage.absolutePath(target), { recursive: true, force: true });
  await pool.end();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

for (const [name, scenes] of Object.entries(WORKFLOWS)) {
  test(`${name} runs and sends every scene its own prompt and images in order`, async () => {
    const { run, document } = await runExample(name);
    assert.equal(run.status, "completed", JSON.stringify(run));
    assert.equal(received.length, 3, "each scene calls the engine once");

    const generators = document.nodes.filter((node) => node.type === "imageGenerator");
    assert.deepEqual(generators.map((node) => node.id).sort(), Object.keys(scenes).sort());
    for (const generator of generators) {
      assert.equal(generator.data.status, "done", generator.label);
      assert.equal(generator.data.results.length, 1, generator.label);
      const image = await sharp(storage.absolutePathFromPublicUrl(generator.data.results[0].imageUrl)).metadata();
      assert.deepEqual([image.width, image.height], [32, 40], generator.label);

      const scene = scenes[generator.id];
      const calls = received.filter((call) => scene.prompt.test(call.prompt));
      assert.equal(calls.length, 1, `${generator.label}: one call with this scene's prompt`);
      const [call] = calls;
      const promptNode = document.nodes.find((node) => node.id === generator.id.replace("generator-", "prompt-"));
      assert.equal(call.prompt, promptNode.data.text, "the whole prompt arrives unchanged");
      assert.equal(call.model, "test-model");
      assert.equal(call.outputSettings.aspectRatio, "4:5");
      assert.equal(call.referencePaths.length, scene.images.length, generator.label);
      for (const [index, expected] of scene.images.entries()) {
        await assertSameImage(call.referencePaths[index], expected, `${generator.label}: image ${index + 1} is ${path.basename(expected)}`);
      }
    }
    const urls = generators.map((node) => node.data.results[0].imageUrl);
    assert.equal(new Set(urls).size, 3, "each scene has its own image");
  });
}

test("one failing scene is reported and does not stop the other two", async (t) => {
  t.after(() => { failWhen = null; });
  failWhen = /carries the woman piggyback/;
  // A re-run keeps an earlier image on a node, so count what this run produced.
  const { run, document } = await runExample("Example: couple story");
  assert.equal(run.status, "partial");
  assert.equal(received.length, 3);
  assert.equal(run.outputs.length, 2, JSON.stringify(run.outputs));
  const status = (id) => document.nodes.find((node) => node.id === id).data.status;
  assert.equal(status("generator-piggyback"), "error");
  assert.equal(status("generator-holding-hands"), "done");
  assert.equal(status("generator-cozy-cafe"), "done");
});
