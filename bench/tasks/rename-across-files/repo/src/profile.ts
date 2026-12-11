import { getUserName, type User } from "./user.ts";

export function profileHeader(user: User): string {
	const name = getUserName(user);
	return `${name}\n${"=".repeat(name.length)}`;
}
