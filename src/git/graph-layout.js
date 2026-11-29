// Commit graph layout for git-graph: which lane (column) each commit sits in and the
// edges each row draws. No DOM; graph.js turns rows into SVG.
//
// Each row is one commit (newest first, as `git log` lists them). Lanes are the columns
// of lines running down the graph; a lane "expects" the commit it is heading to. A row's
// drawing has a top half (lines coming in from the row above and meeting the commit's
// dot) and a bottom half (lines leaving the dot towards its parents). Lanes that just
// pass by run the full height. Empty lanes are closed up straight away, so a line may
// slide left across a row.

export const GRAPH_COLORS = 8;

/**
 * Lay out `commits`: [{ hash, parents: [hash], dashed? }], newest first. A commit with
 * `dashed` (the uncommitted-changes row) draws dashed lines down to its parents.
 * Returns { rows, maxLanes }. Each row is
 *   { lane, color, edges: [{ x1, y1, x2, y2, color, dashed }] }
 * with lanes as x and y as 'top' | 'mid' | 'bottom' (the commit's dot is at lane, 'mid').
 */
export function layoutGraph(commits) {
  let lanes = []; // at the top of the current row: [{ hash, color, dashed }]
  let nextColor = 0;
  let maxLanes = 0;
  const rows = [];
  for (const c of commits) {
    const edges = [];
    let lane = lanes.findIndex((l) => l.hash === c.hash);
    let color;
    const next = lanes.map((l) => (l.hash === c.hash ? null : l));
    if (lane < 0) {
      // A branch tip nothing above leads to: start a new lane.
      lane = next.indexOf(null);
      if (lane < 0) { lane = next.length; next.push(null); }
      color = nextColor++ % GRAPH_COLORS;
    } else {
      color = lanes[lane].color;
    }

    // Parents. The first stays in the commit's lane so a branch runs straight down; others
    // join a lane already heading to them, or take a free one to the right.
    const outs = [];
    c.parents.forEach((p, i) => {
      if (i === 0) {
        next[lane] = { hash: p, color, dashed: !!c.dashed };
        outs.push(lane);
        return;
      }
      let k = next.findIndex((l) => l?.hash === p);
      if (k < 0) {
        k = next.findIndex((l, j) => l === null && j > lane);
        if (k < 0) { k = next.length; next.push(null); }
        next[k] = { hash: p, color: nextColor++ % GRAPH_COLORS, dashed: !!c.dashed };
      }
      outs.push(k);
    });

    // Close up the empty lanes.
    const moved = [];
    const compact = [];
    next.forEach((l, j) => { if (l) { moved[j] = compact.length; compact.push(l); } });

    lanes.forEach((l, j) => {
      if (l.hash === c.hash) edges.push({ x1: j, y1: 'top', x2: lane, y2: 'mid', color: l.color, dashed: l.dashed });
      else edges.push({ x1: j, y1: 'top', x2: moved[j], y2: 'bottom', color: l.color, dashed: l.dashed });
    });
    for (const k of outs) {
      edges.push({ x1: lane, y1: 'mid', x2: moved[k], y2: 'bottom', color: compact[moved[k]].color, dashed: !!c.dashed });
    }

    maxLanes = Math.max(maxLanes, lanes.length, next.length);
    rows.push({ lane, color, edges });
    lanes = compact;
  }
  return { rows, maxLanes };
}
