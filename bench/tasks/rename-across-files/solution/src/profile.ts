import { getDisplayName, type User } from "./user.ts";

export function profileHeader(user: User): string {
	const name = getDisplayName(user);
	return `${name}\n${"=".repeat(name.length)}`;
}
