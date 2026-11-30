import { and, eq } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { merchantMembers, merchants } from "../../db/schema.js";
import type { MembershipRecord } from "../auth/types.js";

export interface MerchantRepository {
  listForUser(userId: string): Promise<MembershipRecord[]>;
  findForUser(userId: string, merchantId: string): Promise<MembershipRecord | undefined>;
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
}
