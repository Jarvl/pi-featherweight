import { getDisplayName, type User } from "./user.ts";

export function greet(user: User): string {
	return `Hello, ${getDisplayName(user)}!`;
}
