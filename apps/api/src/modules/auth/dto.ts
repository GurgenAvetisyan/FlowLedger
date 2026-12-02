import {
  authResponseSchema,
  membershipSchema,
  publicUserSchema,
  type AuthResponse,
  type Membership,
  type PublicUser,
} from "@flowledger/shared";
import type { MembershipRecord, UserRecord } from "./types.js";

export function toPublicUser(user: UserRecord): PublicUser {
  return publicUserSchema.parse({
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    status: user.status,
    createdAt: user.createdAt.toISOString(),
  });
}

export function toMembership(membership: MembershipRecord): Membership {
  return membershipSchema.parse({
    merchant: {
      id: membership.merchant.id,
      name: membership.merchant.name,
      slug: membership.merchant.slug,
      defaultCurrency: membership.merchant.defaultCurrency,
      status: membership.merchant.status,
      createdAt: membership.merchant.createdAt.toISOString(),
    },
    role: membership.role,
    createdAt: membership.createdAt.toISOString(),
  });
}

export function toAuthResponse(
  user: UserRecord,
  memberships: MembershipRecord[],
  platformOperator = false,
): AuthResponse {
  return authResponseSchema.parse({
    user: toPublicUser(user),
    memberships: memberships.map(toMembership),
    platformOperator,
  });
}
