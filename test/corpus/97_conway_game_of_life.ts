// 97. Conway's Game of Life Cellular Automaton Stepper (Glider & Blinker)
function stepLife(grid: number[][]): number[][] {
  const h: number = grid.length;
  const w: number = grid[0].length;
  const next: number[][] = [];
  for (let r: number = 0; r < h; r++) {
    const row: number[] = new Array<number>(w).fill(0);
    for (let c: number = 0; c < w; c++) {
      let live: number = 0;
      for (let dr: number = -1; dr <= 1; dr++) {
        for (let dc: number = -1; dc <= 1; dc++) {
          if (dr === 0 && dc === 0) continue;
          const nr: number = r + dr;
          const nc: number = c + dc;
          if (nr >= 0 && nr < h && nc >= 0 && nc < w) live += grid[nr][nc];
        }
      }
      if (grid[r][c] === 1) row[c] = (live === 2 || live === 3) ? 1 : 0;
      else row[c] = live === 3 ? 1 : 0;
    }
    next.push(row);
  }
  return next;
}

function countLive(grid: number[][]): number {
  let s: number = 0;
  for (const row of grid) for (const v of row) s += v;
  return s;
}

// 8x8 board with a glider in the top-left corner
let board: number[][] = [];
for (let r: number = 0; r < 8; r++) board.push(new Array<number>(8).fill(0));
board[0][1] = 1;
board[1][2] = 1;
board[2][0] = 1;
board[2][1] = 1;
board[2][2] = 1;

const c0: number = countLive(board);
for (let g: number = 0; g < 8; g++) board = stepLife(board);
const c8: number = countLive(board);
// After 8 generations (2 full glider periods), glider shifts by (+2, +2)
const shiftedOk: boolean = board[2][3] === 1 && board[3][4] === 1 && board[4][2] === 1 && board[4][3] === 1 && board[4][4] === 1;
return `c0=${c0}:c8=${c8}:shifted=${shiftedOk}`;
