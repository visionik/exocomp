// 81. Fenwick Tree (Binary Indexed Tree) for Point Updates & Range Sum Queries
class FenwickTree {
  private n: number;
  private tree: number[];

  constructor(size: number) {
    this.n = size;
    this.tree = new Array<number>(size + 1).fill(0);
  }

  add(index: number, delta: number): void {
    let i: number = index + 1;
    while (i <= this.n) {
      this.tree[i] += delta;
      i += i & -i;
    }
  }

  prefixSum(index: number): number {
    let sum: number = 0;
    let i: number = index + 1;
    while (i > 0) {
      sum += this.tree[i];
      i -= i & -i;
    }
    return sum;
  }

  rangeSum(left: number, right: number): number {
    if (left > right) return 0;
    return this.prefixSum(right) - (left > 0 ? this.prefixSum(left - 1) : 0);
  }
}

const data: number[] = [3, 2, -1, 6, 5, 4, -3, 3, 7, 2, 3];
const bit = new FenwickTree(data.length);
for (let i: number = 0; i < data.length; i++) {
  bit.add(i, data[i]);
}
const q1: number = bit.rangeSum(0, 5);
const q2: number = bit.rangeSum(3, 8);
bit.add(4, 10);
bit.add(7, -5);
const q3: number = bit.rangeSum(2, 9);
const q4: number = bit.prefixSum(data.length - 1);
return `q1=${q1}:q2=${q2}:q3=${q3}:total=${q4}`;
