import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");

test("production property creation has no fixed building or unit ceiling", () => {
  for (const identifier of ["MAX_BUILDINGS", "INITIAL_BUILDINGS", "UNIT_COUNT", "UNITS_PER_BUILDING"]) {
    assert.equal(new RegExp(`\\b${identifier}\\b`).test(app), false, `${identifier} must not be an active application limit`);
  }
  assert.doesNotMatch(app, /buildingFull|A building can have up to|would exceed .* units/);
});

test("fresh non-demo workspaces do not receive the sample property", () => {
  assert.match(app, /properties: SAMPLE_DATA_ENABLED \? \[\{/);
  assert.match(app, /\}\] : \[\],\s*structures: \[\]/);
  assert.match(app, /name: SAMPLE_DATA_ENABLED \? "Alex Morgan" : "Workspace administrator"/);
});

test("legacy workspaces recover property records from their saved units", () => {
  assert.match(app, /const legacyPropertyIds = savedProperties\.length \? \[\] : \[\.\.\.new Set\(parsed\.units\.map/);
  assert.match(app, /legacyPropertyIds\.map\(\(id, index\) => \(\{/);
  assert.match(app, /propertyId: String\(unit\.propertyId \|\| "disiplina-village"\)/);
});

test("the versioned model can store optional structures and floors", () => {
  assert.match(app, /const PROPERTY_MODEL_VERSION = 2/);
  assert.match(app, /parsed\.structures = Array\.isArray\(parsed\.structures\)/);
  assert.match(app, /floors: Array\.isArray\(structure\.floors\)/);
});
