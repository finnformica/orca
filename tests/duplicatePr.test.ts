// autoPr's duplicate guard (shared/prState.ts `duplicatePrBlock`): after a squash merge the branch
// still differs from base, so a later run on the same workstream opened a second PR with the merged
// diff (factory-controlled-test #868, #869, #1034, #1038). No PR when the branch's most recent PR
// merged at the tip; a PR when the tip has new commits or the last PR closed without a merge.
import { describe, expect, test } from "bun:test";
import { duplicatePrBlock } from "../shared/prState";

const merged = "a".repeat(40);
const later = "b".repeat(40);

describe("duplicatePrBlock", () => {
  test("merged PR and the tip equals its merged head: no new PR", () => {
    expect(duplicatePrBlock({ number: 1036, state: "MERGED", head: merged }, merged)).toBe(`PR #1036 merged at this tip (aaaaaaa) and the branch has no commit since`);
  });

  test("merged PR and the tip has commits after it: open the PR", () => {
    expect(duplicatePrBlock({ number: 1036, state: "MERGED", head: merged }, later)).toBeUndefined();
  });

  test("closed without a merge: open the PR", () => {
    expect(duplicatePrBlock({ number: 1036, state: "CLOSED", head: merged }, merged)).toBeUndefined();
  });

  test("no PR before, or no head known: open the PR", () => {
    expect(duplicatePrBlock(undefined, merged)).toBeUndefined();
    expect(duplicatePrBlock({ number: 1036, state: "MERGED" }, merged)).toBeUndefined();
  });
});
