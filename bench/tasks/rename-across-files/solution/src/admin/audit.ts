import { getDisplayName, type User } from "../user.ts";

export function auditLine(user: User, action: string): string {
	return `[audit] ${getDisplayName(user)} ${action}`;
}

export function auditLines(users: User[], action: string): string[] {
	return users.map((u) => `[audit] ${getDisplayName(u)} ${action}`);
}
