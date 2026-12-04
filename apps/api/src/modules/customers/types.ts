import type {
  CustomerDetailQuery,
  CustomerDetailResponse,
  CustomerListQuery,
  CustomerListResponse,
} from "@flowledger/shared";

export type CustomerResult<T> =
  | { access: "authorized"; value: T }
  | { access: "not_found" }
  | { access: "suspended" };

export interface CustomerRepository {
  list(
    userId: string,
    merchantId: string,
    query: CustomerListQuery,
  ): Promise<CustomerResult<CustomerListResponse>>;
  detail(
    userId: string,
    merchantId: string,
    query: CustomerDetailQuery,
  ): Promise<CustomerResult<CustomerDetailResponse | undefined>>;
}
