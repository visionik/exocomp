// 03: Multi-level class inheritance, super(), super.method(), static members, get/set accessors
class Shape {
  static created = 0;
  kind: string;
  constructor(kind: string) {
    this.kind = kind;
    Shape.created += 1;
  }
  describe(): string {
    return `shape(${this.kind})`;
  }
}

class Rectangle extends Shape {
  _w: number;
  _h: number;
  constructor(w: number, h: number) {
    super("rect");
    this._w = w;
    this._h = h;
  }
  get area(): number {
    return this._w * this._h;
  }
  set width(v: number) {
    if (v <= 0) throw new RangeError("width must be positive");
    this._w = v;
  }
  describe(): string {
    return `${super.describe()}[${this._w}x${this._h}=${this.area}]`;
  }
}

class Square extends Rectangle {
  constructor(side: number) {
    super(side, side);
    this.kind = "square";
  }
}

const r = new Rectangle(3, 4);
r.width = 5;
const sq = new Square(6);
return {
  created: Shape.created,
  rDesc: r.describe(),
  sqDesc: sq.describe(),
  sqIsRect: sq instanceof Rectangle,
  sqIsShape: sq instanceof Shape,
};
