// Run with: node --test    (all names are made up)
import test from "node:test";
import assert from "node:assert/strict";
import { attendance, cleanList, rows } from "../src/roster.js";

const LIST = ["TAN WEI LING, RACHEL", "LIM JIA HAO", "NURUL AIN BINTE RAHMAN", "NG WEI JIE", "TAN WEI JIE", "José Álvarez", "KUMAR S/O RAJAN", "陈美玲"];
const got = (names, list = LIST, here) => {
  const people = names.map((n) => (typeof n === "string" ? { n } : n)), a = attendance(list, people, here);
  const o = {}; a.list.forEach((s) => s.p.forEach((i) => { o[people[i].n] = s.n; }));
  return { o, left: Object.fromEntries(a.left.map(({ i, g }) => [people[i].n, g < 0 ? null : list[g]])), guests: a.guests.map((i) => people[i].n), absent: a.list.filter((s) => !s.p.length && !s.hand).map((s) => s.n), a, people };
};

test("clear matches are made automatically", () => {
  const { o, left } = got(["Rachel Tan", "jia hao lim", "Weijie Ng", "Jose Alvarez", "kumar rajan", "陈美玲", "Nurul Ain"]);
  assert.deepEqual(o, { "Rachel Tan": LIST[0], "jia hao lim": LIST[1], "Weijie Ng": LIST[3], "Jose Alvarez": LIST[5], "kumar rajan": LIST[6], "陈美玲": LIST[7], "Nurul Ain": LIST[2] });
  assert.deepEqual(left, {});
});
test("doubtful names are left for the instructor, with a guess only when one stands out", () => {
  const { o, left, absent } = got(["Rachel", "Wei Jie", "Nurull", "Zoe Quek"]);
  assert.deepEqual(o, {});
  assert.deepEqual(left, { Rachel: LIST[0], "Wei Jie": null, Nurull: LIST[2], "Zoe Quek": null });
  assert.equal(absent.length, LIST.length);
});
test("an exact name beats a longer one that contains it", () => {
  assert.equal(got(["Tan Wei Ling"], ["TAN WEI LING", "TAN WEI LING RACHEL"]).o["Tan Wei Ling"], "TAN WEI LING");
});
test("two people are never matched to one student automatically", () => {
  const { o, left } = got(["Rachel Tan", "Tan Wei Ling"]);
  assert.deepEqual(o, {}); assert.equal(Object.keys(left).length, 2);
});
test("students who share a name stay separate and are not guessed", () => {
  const list = cleanList(["Tan Wei Ling", "Tan Wei Ling", "", "42", "  Lim   Jia Hao "]);
  assert.deepEqual(list, ["Tan Wei Ling", "Tan Wei Ling (2)", "Lim Jia Hao"]);
  assert.deepEqual(got(["Tan Wei Ling"], list).left, { "Tan Wei Ling": null });
});
test("the instructor's choices win, and removed people do not count", () => {
  const { o, left, guests, absent } = got([{ n: "Ray", l: LIST[0] }, { n: "Guest", l: "" }, { n: "Lim Jia Hao", l: null }, { n: "Ng Wei Jie", x: true }], LIST, [LIST[4]]);
  assert.deepEqual(o, { Ray: LIST[0] }); assert.deepEqual(guests, ["Guest"]); assert.deepEqual(left, { "Lim Jia Hao": LIST[1] });
  assert.ok(absent.includes(LIST[3])); assert.ok(!absent.includes(LIST[4]));
});
test("download rows", () => {
  const { a, people } = got(["Rachel Tan", "Zoe Quek", { n: "Prank", x: true }], LIST.slice(0, 2));
  assert.deepEqual(rows(a, people, [[0, 0, 30], [0, 0, 5], [2, 0, 4]]).slice(1), [
    [LIST[0], "Yes", 2, 35, "Rachel Tan"], [LIST[1], "No", 0, 0, ""], ["Zoe Quek", "Not matched to the list", 0, 0, "Zoe Quek"], ["Prank", "Removed", 1, 4, "Prank"]]);
});
