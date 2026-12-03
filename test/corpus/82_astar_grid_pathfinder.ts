// 82. A* Grid Pathfinder with Manhattan Heuristic & Obstacles
interface Point {
  r: number;
  c: number;
}

function astarShortestPath(grid: number[][], start: Point, goal: Point): number {
  const rows: number = grid.length;
  const cols: number = grid[0].length;
  const key = (r: number, c: number): number => r * cols + c;
  const h = (r: number, c: number): number => Math.abs(r - goal.r) + Math.abs(c - goal.c);

  const gScore: number[] = new Array<number>(rows * cols).fill(1e9);
  const closed: boolean[] = new Array<boolean>(rows * cols).fill(false);
  const open: number[] = [];

  const startK: number = key(start.r, start.c);
  const goalK: number = key(goal.r, goal.c);
  gScore[startK] = 0;
  open.push(startK);

  const dirs: number[][] = [[-1, 0], [1, 0], [0, -1], [0, 1]];

  while (open.length > 0) {
    let bestIdx: number = 0;
    let bestF: number = 1e18;
    for (let i: number = 0; i < open.length; i++) {
      const k: number = open[i];
      const r: number = Math.floor(k / cols);
      const c: number = k % cols;
      const f: number = gScore[k] + h(r, c);
      if (f < bestF) {
        bestF = f;
        bestIdx = i;
      }
    }
    const cur: number = open[bestIdx];
    open.splice(bestIdx, 1);
    if (cur === goalK) return gScore[cur];
    if (closed[cur]) continue;
    closed[cur] = true;

    const cr: number = Math.floor(cur / cols);
    const cc: number = cur % cols;
    for (const d of dirs) {
      const nr: number = cr + d[0];
      const nc: number = cc + d[1];
      if (nr < 0 || nr >= rows || nc < 0 || nc >= cols) continue;
      if (grid[nr][nc] === 1) continue;
      const nk: number = key(nr, nc);
      if (closed[nk]) continue;
      const tentative: number = gScore[cur] + 1;
      if (tentative < gScore[nk]) {
        gScore[nk] = tentative;
        open.push(nk);
      }
    }
  }
  return -1;
}

const maze: number[][] = [
  [0, 0, 0, 1, 0, 0],
  [1, 1, 0, 1, 0, 1],
  [0, 0, 0, 0, 0, 0],
  [0, 1, 1, 1, 1, 0],
  [0, 0, 0, 0, 0, 0],
];

const d1: number = astarShortestPath(maze, { r: 0, c: 0 }, { r: 4, c: 5 });
const d2: number = astarShortestPath(maze, { r: 4, c: 0 }, { r: 0, c: 5 });
return `d1=${d1}:d2=${d2}`;
