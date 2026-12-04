import { and, asc, eq } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { merchantMembers, merchants, platformOperators, users } from "../../db/schema.js";
import type { MembershipRecord, MembershipRole } from "../auth/types.js";

export interface MerchantMemberRecord {
  userId: string;
  firstName: string;
  lastName: string;
  email: string;
  role: MembershipRole;
  joinedAt: Date;
}

export interface MerchantSettingsData {
  membership: MembershipRecord;
  platformOperator: boolean;
  members: MerchantMemberRecord[];
}

export type MerchantAccessResult<T> =
  | { access: "authorized"; value: T }
  | { access: "not_found" }
  | { access: "suspended" }
  | { access: "forbidden" };

export interface MerchantRepository {
  listForUser(userId: string): Promise<MembershipRecord[]>;
  findForUser(userId: string, merchantId: string): Promise<MembershipRecord | undefined>;
  settings?(
    userId: string,
    merchantId: string,
  ): Promise<MerchantAccessResult<MerchantSettingsData>>;
  updateProfile?(
    userId: string,
    merchantId: string,
    input: { name: string },
  ): Promise<MerchantAccessResult<MembershipRecord>>;
}

export class DrizzleMerchantRepository implements MerchantRepository {
  constructor(private readonly database: Database["db"]) {}

  async listForUser(userId: string): Promise<MembershipRecord[]> {
    return this.database
      .select({
        merchant: merchants,
        role: merchantMembers.role,
        createdAt: merchantMembers.createdAt,
      })
      .from(merchantMembers)
      .innerJoin(merchants, eq(merchants.id, merchantMembers.merchantId))
      .where(and(eq(merchantMembers.userId, userId), eq(merchants.status, "active")));
  }

  async findForUser(userId: string, merchantId: string): Promise<MembershipRecord | undefined> {
    const [membership] = await this.database
      .select({
        merchant: merchants,
        role: merchantMembers.role,
        createdAt: merchantMembers.createdAt,
      })
      .from(merchantMembers)
      .innerJoin(merchants, eq(merchants.id, merchantMembers.merchantId))
      .where(and(eq(merchantMembers.userId, userId), eq(merchantMembers.merchantId, merchantId)))
      .limit(1);
    return membership;
  }

  async settings(
    userId: string,
    merchantId: string,
  ): Promise<MerchantAccessResult<MerchantSettingsData>> {
    return this.database.transaction(
      async (transaction) => {
        const [membership] = await transaction
          .select({
            merchant: merchants,
            role: merchantMembers.role,
            createdAt: merchantMembers.createdAt,
          })
          .from(merchantMembers)
          .innerJoin(merchants, eq(merchants.id, merchantMembers.merchantId))
          .where(
            and(eq(merchantMembers.userId, userId), eq(merchantMembers.merchantId, merchantId)),
          )
          .limit(1);
        if (!membership) return { access: "not_found" };
        if (membership.merchant.status === "suspended") return { access: "suspended" };

        const [operatorRow] = await transaction
          .select({ userId: platformOperators.userId })
          .from(platformOperators)
          .where(and(eq(platformOperators.userId, userId), eq(platformOperators.status, "active")))
          .limit(1);

        const members = await transaction
          .select({
            userId: users.id,
            firstName: users.firstName,
            lastName: users.lastName,
            email: users.email,
            role: merchantMembers.role,
            joinedAt: merchantMembers.createdAt,
          })
          .from(merchantMembers)
          .innerJoin(users, eq(users.id, merchantMembers.userId))
          .where(eq(merchantMembers.merchantId, merchantId))
          .orderBy(asc(merchantMembers.createdAt), asc(users.id));

        return {
          access: "authorized",
          value: {
            membership,
            platformOperator: Boolean(operatorRow),
            members,
          },
        };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async updateProfile(
    userId: string,
    merchantId: string,
    input: { name: string },
  ): Promise<MerchantAccessResult<MembershipRecord>> {
    return this.database.transaction(async (transaction) => {
      const [membership] = await transaction
        .select({
          merchant: merchants,
          role: merchantMembers.role,
          createdAt: merchantMembers.createdAt,
        })
        .from(merchantMembers)
        .innerJoin(merchants, eq(merchants.id, merchantMembers.merchantId))
        .where(and(eq(merchantMembers.userId, userId), eq(merchantMembers.merchantId, merchantId)))
        .limit(1);
      if (!membership) return { access: "not_found" };
      if (membership.merchant.status === "suspended") return { access: "suspended" };
      if (membership.role === "viewer") return { access: "forbidden" };

      const [updatedMerchant] = await transaction
        .update(merchants)
        .set({
          name: input.name,
          updatedAt: new Date(),
        })
        .where(and(eq(merchants.id, merchantId), eq(merchants.status, "active")))
        .returning();
      if (!updatedMerchant) return { access: "suspended" };

      return {
        access: "authorized",
        value: {
          merchant: updatedMerchant,
          role: membership.role,
          createdAt: membership.createdAt,
        },
      };
    });
  }
}
