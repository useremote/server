/** Carry the rounding error per axis across relative pointer events in one capture. */
export class RelativeMotion {
  private x = 0;
  private y = 0;

  reset = () => { this.x = this.y = 0; };

  move(dx: number, dy: number, scale: number) {
    this.x += dx * scale;
    this.y += dy * scale;
    const x = Math.round(this.x), y = Math.round(this.y);
    this.x -= x;
    this.y -= y;
    return [x, y] as const;
  }
}
