export function clamp(n: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, n));
}

export function sum(xs: number[]): number {
	return xs.reduce((a, b) => a + b, 0);
}
