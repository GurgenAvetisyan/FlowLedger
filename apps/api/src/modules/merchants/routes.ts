import { membershipSchema } from "@flowledger/shared";
import type { Router } from "express";
import { z } from "zod";
import { HttpError } from "../../middleware/errors.js";
import { asyncRoute, requireAuthentication } from "../auth/routes.js";
import { toMembership } from "../auth/dto.js";
import type { MerchantRepository } from "./repository.js";

const merchantIdSchema = z.string().uuid();

export function configureMerchantRoutes(router: Router, repository: MerchantRepository): void {
  router.get(
    "/api/v1/merchants",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      const memberships = await repository.listForUser(userId);
      response
        .set("Cache-Control", "private, no-store")
        .json(z.array(membershipSchema).parse(memberships.map(toMembership)));
    }),
  );

  router.get(
    "/api/v1/merchants/:id",
    requireAuthentication,
    asyncRoute(async (request, response) => {
      const userId = request.session.userId;
      if (!userId) throw new HttpError(401, "Authentication required");
      const merchantId = merchantIdSchema.parse(request.params.id);
      const membership = await repository.findForUser(userId, merchantId);
      if (!membership) throw new HttpError(404, "Merchant not found");
      if (membership.merchant.status === "suspended") {
        throw new HttpError(403, "Merchant unavailable");
      }
      response
        .set("Cache-Control", "private, no-store")
        .json(membershipSchema.parse(toMembership(membership)));
    }),
  );
}
