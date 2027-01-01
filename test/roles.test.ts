import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadRole, stackRules, type RepoProfile } from "../src/config.ts";

test("every instruction of every role is a text: a colon with a space inside one makes YAML read it as something else", async () => {
  for (const file of readdirSync(join(import.meta.dirname, "..", "roles"))) {
    const role = await loadRole(file.replace(/\.yaml$/, ""));
    for (const text of [role.goal, role.done ?? "", ...role.instructions]) assert.equal(typeof text, "string", `${file}: ${JSON.stringify(text)}`);
  }
});

test("whoever judges the look of a ticket gets the layout rules its executor got", () => {
  const repos = [{ stacks: ["web"] } as RepoProfile];
  const rules = stackRules("executor", repos);
  assert.match(rules!, /44 × 44 px/);
  assert.equal(stackRules("look-verifier", repos), rules);
});
