// Throwaway. The guest of the experiments.
let mark = null;
const held = [];

export default class App {
  ping() {
    return "pong";
  }
  setMark(value) {
    mark = value;
    return true;
  }
  getMark() {
    return mark;
  }
  spin(ms) {
    const end = Date.now() + ms;
    let turns = 0;
    while (Date.now() < end) turns += 1;
    return turns;
  }
  spinForever() {
    for (;;) {}
  }
  // Holds `mib` more MiB of memory that the garbage collector cannot free.
  grow(mib) {
    for (let i = 0; i < mib; i++) held.push(new Uint8Array(2 ** 20).fill(1));
    return held.length;
  }
}
