import { eq } from 'drizzle-orm';
import type { UserRepository } from '../../../application/ports/user-repository.js';
import { users } from '../schema.js';
import type { TransactionBinding } from './transaction-binding.js';

export class DrizzleUserRepository implements UserRepository {
  constructor(private readonly binding: TransactionBinding) {}

  /** Reads only the id: personal columns are never selected. */
  async exists(userId: number): Promise<boolean> {
    const rows = await this.binding
      .transaction()
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return rows.length > 0;
  }
}
