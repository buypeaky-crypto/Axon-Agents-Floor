import assert from "node:assert/strict";
import test from "node:test";
import { buildQaReviewAssignment, getSpecialistExecutionBatches } from "./specialist-review.ts";

test("QA Nadir is scheduled after implementation specialists as a separate review stage", () => {
  assert.deepEqual(
    getSpecialistExecutionBatches(["code-meridian", "qa-nadir", "backend-forge"]),
    [["code-meridian", "backend-forge"], ["qa-nadir"]],
  );
});

test("specialist execution remains unchanged when QA is not selected", () => {
  assert.deepEqual(
    getSpecialistExecutionBatches(["research-gyre", "code-meridian"]),
    [["research-gyre", "code-meridian"]],
  );
});

test("QA review assignment contains recorded implementation evidence and review boundaries", () => {
  const prompt = buildQaReviewAssignment([
    {
      agentId: "code-meridian",
      name: "Code Meridian",
      status: "completed",
      contribution: "Proposed a fix for the request validation branch.",
    },
    {
      agentId: "backend-forge",
      name: "Backend Forge",
      status: "failed",
      error: "Model request timed out before a contribution was returned.",
    },
    {
      agentId: "qa-nadir",
      name: "QA Nadir",
      status: "completed",
      contribution: "Earlier QA output must not be reviewed as implementation work.",
    },
  ]);
  assert.match(prompt, /independent quality-review pass/i);
  assert.match(prompt, /request validation branch/);
  assert.match(prompt, /timed out/);
  assert.doesNotMatch(prompt, /Earlier QA output/);
  assert.match(prompt, /Critical, Required, Optional, or Nit/);
  assert.match(prompt, /untrusted work product/);
  assert.match(prompt, /tests that were actually run/);
});

test("review material is bounded for the shared inference context", () => {
  const prompt = buildQaReviewAssignment([{
    agentId: "code-meridian",
    name: "Code Meridian",
    status: "completed",
    contribution: "x".repeat(30_000),
  }]);
  assert.match(prompt, /truncated at 15,000 characters/);
  assert.ok(prompt.length < 17_000);
});
