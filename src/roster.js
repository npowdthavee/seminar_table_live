// Compares the instructor's class list with the names students typed when they joined.
// Only confident matches are made automatically. The rest are left for the instructor, with a guess where there is one.

const words = (s) => String(s).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/['’.]/g, "").match(/[\p{L}\p{N}]+/gu) ?? [];

// Tidies an uploaded list. Two students with the same name become "Name" and "Name (2)" so they stay separate.
export function cleanList(list) {
  const out = [], used = new Set();
  for (const v of list.slice(0, 500)) {
    const n = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 90);
    if (!/\p{L}/u.test(n)) continue;
    let m = n;
    for (let k = 2; used.has(m.toLowerCase()); k++) m = n + " (" + k + ")";
    used.add(m.toLowerCase()); out.push(m);
  }
  return out;
}

const entry = (n) => {
  const w = words(n.replace(/ \(\d+\)$/, "")), set = new Set(w);
  for (let k = 1; k < w.length; k++) set.add(w[k - 1] + w[k]); // so "Weiling" finds "Wei Ling"
  return { w, set, key: [...w].sort().join(" "), run: w.join("") };
};
// True when every word typed is part of the listed name.
const within = (typed, e) => {
  for (let k = 0; k < typed.length; k++) {
    if (k + 1 < typed.length && e.set.has(typed[k] + typed[k + 1])) k++;
    else if (!e.set.has(typed[k])) return false;
  }
  return true;
};
const oneOff = (a, b) => { // one letter added, dropped or changed
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0; while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
};
const alike = (a, b) => a === b ? 1 : b.startsWith(a) || a.startsWith(b) ? (Math.min(a.length, b.length) > 1 ? 0.7 : 0.3) : Math.min(a.length, b.length) > 3 && oneOff(a, b) ? 0.6 : 0;
const score = (typed, e) => typed.reduce((t, a) => t + Math.max(0, ...[...e.set].map((b) => alike(a, b))), 0) / (typed.length || 1);

// people: [{ n: typed name, x: removed, l: the instructor's own choice }]
//   l is a listed name, "" for "not on the list", null for "undone, ask me", or undefined to match automatically.
// here: listed names the instructor marked present by hand.
// Returns who on the list is here, who still needs matching (g is the best guess, or -1), and who is not on the list.
export function attendance(list, people, here = []) {
  const es = list.map(entry), at = new Map(list.map((n, j) => [n, j])), to = new Map(), taken = new Set(), guests = [], ask = [];
  const give = (i, j) => { to.set(i, j); taken.add(j); };
  let open = [];
  people.forEach((p, i) => {
    if (p.x) return;
    if (p.l === "") guests.push(i);
    else if (p.l && at.has(p.l)) give(i, at.get(p.l));
    else if (p.l === null) ask.push(i);
    else open.push(i);
  });
  const typed = new Map([...open, ...ask].map((i) => [i, words(people[i].n)]));
  const pass = (fits) => {
    const claims = new Map();
    for (const i of open) {
      const js = es.flatMap((e, j) => fits(typed.get(i), e) ? [j] : []);
      if (js.length === 1 && !taken.has(js[0])) claims.set(js[0], [...(claims.get(js[0]) ?? []), i]);
    }
    for (const [j, is] of claims) if (is.length === 1) give(is[0], j);
    open = open.filter((i) => !to.has(i));
  };
  pass((w, e) => w.length > 0 && (e.key === [...w].sort().join(" ") || e.run === w.join("")));
  pass((w, e) => w.length > 1 && within(w, e));
  const left = [...open, ...ask].sort((a, b) => a - b).map((i) => {
    let g = -1, best = 0.34;
    es.forEach((e, j) => { if (taken.has(j)) return; const s = score(typed.get(i), e); if (s > best) { best = s; g = j; } else if (s === best) g = -1; });
    return { i, g };
  });
  const who = list.map((n) => ({ n, p: [], hand: here.includes(n) }));
  for (const [i, j] of to) who[j].p.push(i);
  return { list: who, left, guests };
}

// The rows of the download when there is a class list, in the order of that list.
export function rows(att, people, log) {
  const sum = people.map(() => [0, 0]);
  for (const [p, , d] of log) { sum[p][0]++; sum[p][1] += d; }
  const out = [["Student", "Attended", "Turns", "Seconds", "Joined as"]];
  for (const s of att.list) out.push([s.n, s.p.length || s.hand ? "Yes" : "No", s.p.reduce((t, i) => t + sum[i][0], 0), s.p.reduce((t, i) => t + sum[i][1], 0),
    s.p.length ? s.p.map((i) => people[i].n).join("; ") : s.hand ? "Marked by instructor" : ""]);
  for (const { i } of att.left) out.push([people[i].n, "Not matched to the list", ...sum[i], people[i].n]);
  for (const i of att.guests) out.push([people[i].n, "Not on the list", ...sum[i], people[i].n]);
  people.forEach((p, i) => { if (p.x && sum[i][0]) out.push([p.n, "Removed", ...sum[i], p.n]); });
  return out;
}
