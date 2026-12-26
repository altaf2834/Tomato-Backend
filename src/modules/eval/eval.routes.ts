import { randomUUID } from 'crypto';
import { Router } from 'express';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { withTransaction } from '../../db/pool';
import { Role, signToken } from '../../middleware/auth';

const count = z.number().int().min(0).max(1000);
const schema = z.object({
  riders: count,
  restaurants: count,
  customers: count,
  near: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

async function createUsers(db: PoolClient, role: Role, n: number): Promise<string[]> {
  const ids = Array.from({ length: n }, () => randomUUID());
  await db.query(
    `INSERT INTO users (id, email, role) SELECT id, id || '@eval.local', $2 FROM unnest($1::uuid[]) AS id`,
    [ids, role],
  );
  return ids;
}

export const evalRouter = Router();

evalRouter.post('/actors', async (req, res, next) => {
  try {
    const input = schema.parse(req.body);
    const ids = await withTransaction(async (db) => {
      const riders = await createUsers(db, 'rider', input.riders);
      const restaurants = await createUsers(db, 'restaurant', input.restaurants);
      const customers = await createUsers(db, 'customer', input.customers);
      await db.query('INSERT INTO riders (id, capacity) SELECT unnest($1::uuid[]), $2::int',
        [riders, input.rider_capacity]);
      // Scatter restaurants within roughly 500 m of the requested point.
      await db.query(
        `INSERT INTO restaurants (id, lat, lng)
         SELECT unnest($1::uuid[]), $2::float8 + (random() - 0.5) * 0.009, $3::float8 + (random() - 0.5) * 0.009`,
        [restaurants, input.near.lat, input.near.lng],
      );
      return { riders, restaurants, customers };
    });
    const actor = (role: Role) => (id: string) => ({ id, token: signToken(id, role) });
    res.status(201).json({
      riders: ids.riders.map((id) => ({ ...actor('rider')(id), capacity: input.rider_capacity })),
      restaurants: ids.restaurants.map(actor('restaurant')),
      customers: ids.customers.map(actor('customer')),
    });
  } catch (err) {
    next(err);
  }
});
