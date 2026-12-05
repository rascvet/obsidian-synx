/** Simulated wall clock shared by every fake (vault mtimes, Drive times, engine). */
export class Clock {
	private t: number;

	constructor(start = Date.UTC(2026, 11, 4, 12, 0, 0)) {
		this.t = start;
	}

	readonly now = (): number => this.t;

	advance(ms: number): void {
		this.t += ms;
	}
}
