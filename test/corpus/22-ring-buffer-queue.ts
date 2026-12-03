// 22: Fixed-capacity circular ring buffer queue with wrap-around stress test
class RingBuffer {
  buf: Int32Array;
  cap: number;
  head: number;
  tail: number;
  count: number;

  constructor(cap: number) {
    this.buf = new Int32Array(cap);
    this.cap = cap;
    this.head = 0;
    this.tail = 0;
    this.count = 0;
  }

  push(v: number): boolean {
    if (this.count === this.cap) return false;
    this.buf[this.tail] = v;
    this.tail = (this.tail + 1) % this.cap;
    this.count += 1;
    return true;
  }

  pop(): number | undefined {
    if (this.count === 0) return undefined;
    const v = this.buf[this.head];
    this.head = (this.head + 1) % this.cap;
    this.count -= 1;
    return v;
  }
}

const rb = new RingBuffer(4);
const out: number[] = [];
for (let round = 0; round < 5; round++) {
  rb.push(round * 10 + 1);
  rb.push(round * 10 + 2);
  rb.push(round * 10 + 3);
  out.push(rb.pop() as number);
  out.push(rb.pop() as number);
}
while (rb.count > 0) out.push(rb.pop() as number);
return { len: out.length, first: out[0], last: out[out.length - 1], sum: out.reduce((a, b) => a + b, 0) };
