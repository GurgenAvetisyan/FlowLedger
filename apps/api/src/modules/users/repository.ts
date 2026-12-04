import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Database } from "../../db/client.js";
import { merchantMembers, merchants, platformOperators, users } from "../../db/schema.js";
import type {
  AuthRepository,
  MembershipRecord,
  RegisteredAccount,
  UserRecord,
} from "../auth/types.js";

function databaseError(error: unknown, depth = 0): { code?: string; constraint?: string } {
  if (depth > 3) return {};
  if (typeof error !== "object" || error === null) return {};
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  const constraint =
    "constraint" in error && typeof error.constraint === "string" ? error.constraint : undefined;
  if (code || constraint) return { code, constraint };
  return "cause" in error ? databaseError(error.cause, depth + 1) : {};
}

export function isDuplicateEmailError(error: unknown): boolean {
  const detail = databaseError(error);
  return detail.code === "23505" && detail.constraint === "users_email_unique";
}

function slugBase(name: string): string {
  const base = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
  return base || "merchant";
}

function mapUser(row: typeof users.$inferSelect): UserRecord {
  return {
    id: row.id,
    email: row.email,
    firstName: row.firstName,
    lastName: row.lastName,
    passwordHash: row.passwordHash,
    status: row.status,
    createdAt: row.createdAt,
  };
}

export class DrizzleAuthRepository implements AuthRepository {
  constructor(private readonly database: Database["db"]) {}

  async findUserByEmail(email: string): Promise<UserRecord | undefined> {
    const [row] = await this.database.select().from(users).where(eq(users.email, email)).limit(1);
    return row ? mapUser(row) : undefined;
  }

  async findUserById(id: string): Promise<UserRecord | undefined> {
    const [row] = await this.database.select().from(users).where(eq(users.id, id)).limit(1);
    return row ? mapUser(row) : undefined;
  }

  async register(
    email: string,
    passwordHash: string,
    firstName: string,
    lastName: string,
    merchantName: string,
  ): Promise<RegisteredAccount> {
    return this.database.transaction(async (transaction) => {
      const [user] = await transaction
        .insert(users)
        .values({ email, passwordHash, firstName, lastName })
        .returning();
      if (!user) throw new Error("User insert failed");

      let merchant: typeof merchants.$inferSelect | undefined;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const slug = `${slugBase(merchantName)}-${randomBytes(6).toString("hex")}`;
        try {
          merchant = await transaction.transaction(async (savepoint) => {
            const [created] = await savepoint
              .insert(merchants)
              .values({ name: merchantName, slug, defaultCurrency: "USD" })
              .returning();
            if (!created) throw new Error("Merchant insert failed");
            return created;
          });
          break;
        } catch (error) {
          const detail = databaseError(error);
          if (detail.code !== "23505" || detail.constraint !== "merchants_slug_unique") throw error;
        }
      }
      if (!merchant) throw new Error("Unable to allocate merchant slug");

      const [member] = await transaction
        .insert(merchantMembers)
        .values({ merchantId: merchant.id, userId: user.id, role: "owner" })
        .returning();
      if (!member) throw new Error("Membership insert failed");

      return {
        user: mapUser(user),
        membership: {
          merchant: {
            id: merchant.id,
            name: merchant.name,
            slug: merchant.slug,
            defaultCurrency: merchant.defaultCurrency,
            status: merchant.status,
            createdAt: merchant.createdAt,
          },
          role: member.role,
          createdAt: member.createdAt,
        },
      };
    });
  }

  async membershipsForUser(userId: string): Promise<MembershipRecord[]> {
    const rows = await this.database
      .select({
        merchant: merchants,
        role: merchantMembers.role,
        createdAt: merchantMembers.createdAt,
      })
      .from(merchantMembers)
      .innerJoin(
        merchants,
        and(eq(merchants.id, merchantMembers.merchantId), eq(merchantMembers.userId, userId)),
      );
    return rows;
  }

  async isPlatformOperator(userId: string): Promise<boolean> {
    const [row] = await this.database
      .select({ userId: platformOperators.userId })
      .from(platformOperators)
      .where(and(eq(platformOperators.userId, userId), eq(platformOperators.status, "active")))
      .limit(1);
    return Boolean(row);
  }

  async updateUserProfile(
    userId: string,
    input: { firstName: string; lastName: string },
  ): Promise<UserRecord | undefined> {
    const [updated] = await this.database
      .update(users)
      .set({
        firstName: input.firstName,
        lastName: input.lastName,
        updatedAt: new Date(),
      })
      .where(and(eq(users.id, userId), eq(users.status, "active")))
      .returning();
    return updated ? mapUser(updated) : undefined;
  }

  async updateUserPassword(userId: string, passwordHash: string): Promise<boolean> {
    const [updated] = await this.database
      .update(users)
      .set({
        passwordHash,
        updatedAt: new Date(),
      })
      .where(and(eq(users.id, userId), eq(users.status, "active")))
      .returning({ id: users.id });
    return Boolean(updated);
  }
}
