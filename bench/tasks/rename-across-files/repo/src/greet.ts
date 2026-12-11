import { getUserName, type User } from "./user.ts";

export function greet(user: User): string {
	return `Hello, ${getUserName(user)}!`;
}
