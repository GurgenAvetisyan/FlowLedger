export type UserStatus = "active" | "suspended" | "disabled";
export type MerchantStatus = "active" | "suspended";
export type MembershipRole = "owner" | "admin" | "viewer";

export interface UserRecord {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  passwordHash: string;
  status: UserStatus;
  createdAt: Date;
}

export interface MerchantRecord {
  id: string;
  name: string;
  slug: string;
  defaultCurrency: string;
  status: MerchantStatus;
  createdAt: Date;
}

export interface MembershipRecord {
  merchant: MerchantRecord;
  role: MembershipRole;
  createdAt: Date;
}

export interface RegisteredAccount {
  user: UserRecord;
  membership: MembershipRecord;
}

export interface AuthRepository {
  findUserByEmail(email: string): Promise<UserRecord | undefined>;
  findUserById(id: string): Promise<UserRecord | undefined>;
  register(
    email: string,
    passwordHash: string,
    firstName: string,
    lastName: string,
    merchantName: string,
  ): Promise<RegisteredAccount>;
  membershipsForUser(userId: string): Promise<MembershipRecord[]>;
  isPlatformOperator?(userId: string): Promise<boolean>;
  updateUserProfile?(
    userId: string,
    input: { firstName: string; lastName: string },
  ): Promise<UserRecord | undefined>;
  updateUserPassword?(userId: string, passwordHash: string): Promise<boolean>;
}
