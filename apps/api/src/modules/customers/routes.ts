import {
  customerDetailQuerySchema,
  customerDetailResponseSchema,
  customerListQuerySchema,
  customerListResponseSchema,
} from "@flowledger/shared";
import type { Request, Router } from "express";
import { z } from "zod";
import { HttpError } from "../../middleware/errors.js";
import { asyncRoute, requireAuthentication } from "../auth/routes.js";
import type { CustomerRepository, CustomerResult } from "./types.js";

const idSchema = z.string().uuid();

function userId(request: Request): string {
  const id = request.session.userId;
  if (!id) throw new HttpError(401, "Authentication required");
  return id;
}

function requireValue<T>(result: CustomerResult<T>): T {
  if (result.access === "not_found") throw new HttpError(404, "Merchant not found");
  if (result.access === "suspended") throw new HttpError(403, "Merchant unavailable");
  return result.value;
}

export function configureCustomerRoutes(router: Router, repository: CustomerRepository): void {
  router.get(
    "/api/v1/merchants/:merchantId/customers",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const query = customerListQuerySchema.parse(request.query);
      const value = requireValue(await repository.list(userId(request), merchantId, query));
      response
        .set("Cache-Control", "private, no-store")
        .json(customerListResponseSchema.parse(value));
    }),
  );

  router.get(
    "/api/v1/merchants/:merchantId/customers/detail",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const merchantId = idSchema.parse(request.params.merchantId);
      const query = customerDetailQuerySchema.parse(request.query);
      const value = requireValue(await repository.detail(userId(request), merchantId, query));
      if (!value) throw new HttpError(404, "Customer not found");
      response
        .set("Cache-Control", "private, no-store")
        .json(customerDetailResponseSchema.parse(value));
    }),
  );
}
