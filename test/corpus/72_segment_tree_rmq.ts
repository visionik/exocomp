// 72. Iterative Segment Tree (range sum + range min + point updates)
class SegTree {
  n: number;
  sumTree: Int32Array;
  minTree: Int32Array;

  constructor(arr: number[]) {
    this.n = arr.length;
    this.sumTree = new Int32Array(this.n * 2);
    this.minTree = new Int32Array(this.n * 2);
    for (let i: number = 0; i < this.n; i++) {
      this.sumTree[this.n + i] = arr[i];
      this.minTree[this.n + i] = arr[i];
    }
    for (let i: number = this.n - 1; i > 0; i--) {
      this.sumTree[i] = this.sumTree[i << 1] + this.sumTree[(i << 1) | 1];
      const l: number = this.minTree[i << 1];
      const r: number = this.minTree[(i << 1) | 1];
      this.minTree[i] = l < r ? l : r;
    }
  }

  update(idx: number, val: number): void {
    let p: number = idx + this.n;
    this.sumTree[p] = val;
    this.minTree[p] = val;
    while (p > 1) {
      p >>= 1;
      this.sumTree[p] = this.sumTree[p << 1] + this.sumTree[(p << 1) | 1];
      const l: number = this.minTree[p << 1];
      const r: number = this.minTree[(p << 1) | 1];
      this.minTree[p] = l < r ? l : r;
    }
  }

  querySum(l0: number, r0: number): number {
    let l: number = l0 + this.n;
    let r: number = r0 + this.n;
    let s: number = 0;
    while (l < r) {
      if ((l & 1) === 1) s += this.sumTree[l++];
      if ((r & 1) === 1) s += this.sumTree[--r];
      l >>= 1;
      r >>= 1;
    }
    return s;
  }

  queryMin(l0: number, r0: number): number {
    let l: number = l0 + this.n;
    let r: number = r0 + this.n;
    let best: number = 2147483647;
    while (l < r) {
      if ((l & 1) === 1) {
        if (this.minTree[l] < best) best = this.minTree[l];
        l += 1;
      }
      if ((r & 1) === 1) {
        r -= 1;
        if (this.minTree[r] < best) best = this.minTree[r];
      }
      l >>= 1;
      r >>= 1;
    }
    return best;
  }
}

const st = new SegTree([9, 3, 7, 1, 8, 2, 6, 4]);
const a: number = st.querySum(1, 6);
const b: number = st.queryMin(0, 5);
st.update(3, 12);
st.update(5, -5);
const c: number = st.querySum(0, 8);
const d: number = st.queryMin(2, 7);
return `${a},${b},${c},${d}`;
