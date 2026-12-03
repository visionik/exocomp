// 94. 4th-Order Runge-Kutta (RK4) Harmonic Oscillator ODE Integrator
interface OscState {
  x: number;
  v: number;
}

function rk4Step(s: OscState, dt: number, omega2: number): OscState {
  const k1x: number = s.v;
  const k1v: number = -omega2 * s.x;

  const k2x: number = s.v + 0.5 * dt * k1v;
  const k2v: number = -omega2 * (s.x + 0.5 * dt * k1x);

  const k3x: number = s.v + 0.5 * dt * k2v;
  const k3v: number = -omega2 * (s.x + 0.5 * dt * k2x);

  const k4x: number = s.v + dt * k3v;
  const k4v: number = -omega2 * (s.x + dt * k3x);

  return {
    x: s.x + (dt / 6) * (k1x + 2 * k2x + 2 * k3x + k4x),
    v: s.v + (dt / 6) * (k1v + 2 * k2v + 2 * k3v + k4v),
  };
}

let st: OscState = { x: 1.0, v: 0.0 };
const steps: number = 200;
const dt: number = Math.PI / steps;
for (let i: number = 0; i < steps; i++) {
  st = rk4Step(st, dt, 1.0);
}
const energy: number = 0.5 * (st.x * st.x + st.v * st.v);
return `x=${Math.round(st.x * 10000)}:v=${Math.round(st.v * 10000)}:E=${Math.round(energy * 10000)}`;
