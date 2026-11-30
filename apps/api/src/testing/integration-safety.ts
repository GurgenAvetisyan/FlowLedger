export function assertIsolatedIntegrationTargets(databaseUrl: string, redisUrl: string): void {
  const parsedDatabaseUrl = new URL(databaseUrl);
  const databaseName = decodeURIComponent(parsedDatabaseUrl.pathname.slice(1));
  if (!databaseName.endsWith("_test")) {
    throw new Error("TEST_DATABASE_URL database name must end in _test");
  }

  const parsedRedisUrl = new URL(redisUrl);
  const redisDatabase = Number(parsedRedisUrl.pathname.slice(1));
  if (
    parsedRedisUrl.pathname === "" ||
    parsedRedisUrl.pathname === "/" ||
    !Number.isInteger(redisDatabase) ||
    redisDatabase <= 0
  ) {
    throw new Error("TEST_REDIS_URL must use an isolated non-default Redis DB index");
  }
}
