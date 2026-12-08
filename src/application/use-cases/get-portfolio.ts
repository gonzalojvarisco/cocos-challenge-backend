import { deriveAccountState, type AccountState } from '../../domain/account/account-state.js';
import { isCashInstrument, type Instrument } from '../../domain/instrument/instrument.js';
import type { Money } from '../../domain/shared/money.js';
import { valuePortfolio, type Portfolio } from '../../domain/portfolio/value-portfolio.js';
import { NotFoundError } from '../errors/application-errors.js';
import type { ReadRepositories, ReadTransactionRunner } from '../ports/read-transaction-runner.js';

/** What the snapshot provides to the valuation: domain values only, no repository. */
interface PortfolioData {
  readonly state: AccountState;
  readonly instruments: readonly Instrument[];
  readonly closes: ReadonlyMap<number, Money | null>;
}

const NO_INSTRUMENTS: readonly Instrument[] = [];
const NO_CLOSES: ReadonlyMap<number, Money | null> = new Map();

/**
 * Reads a user's portfolio (portfolio spec; plan, section 5).
 *
 * Every query runs in one read-only snapshot, with no user lock (ADR 0005 §4).
 * The account state is derived inside it, because the next queries depend on
 * it; the valuation runs after the snapshot ends, so no connection is held
 * while it runs. At most four queries per read, none for an empty id list (T5).
 */
export class GetPortfolio {
  constructor(private readonly readTransactionRunner: ReadTransactionRunner) {}

  async execute(userId: number): Promise<Portfolio> {
    const data = await this.readTransactionRunner.runReadOnly((repositories) =>
      readPortfolioData(repositories, userId),
    );
    return valuePortfolio(data.state, data.instruments, data.closes);
  }
}

async function readPortfolioData(
  repositories: ReadRepositories,
  userId: number,
): Promise<PortfolioData> {
  // The first query establishes the snapshot (spec, section 6).
  if (!(await repositories.users.exists(userId))) {
    throw new NotFoundError('user-not-found', 'User not found');
  }

  const orders = await repositories.orders.findByUserInChronologicalOrder(userId);
  const state = deriveAccountState(orders);

  // Only the instruments that can be positions are read: holding > 0 (D5).
  const heldIds = [...state.instruments]
    .filter(([, balance]) => balance.holding > 0n)
    .map(([instrumentId]) => instrumentId);
  const instruments =
    heldIds.length === 0 ? NO_INSTRUMENTS : await repositories.instruments.findByIds(heldIds);

  // Prices only for the instruments that are listed: never the cash instrument (D39).
  const listedIds = instruments
    .filter((instrument) => !isCashInstrument(instrument))
    .map((instrument) => instrument.id);
  let closes = NO_CLOSES;
  if (listedIds.length > 0) {
    const found = await repositories.marketData.findLatestCloses(listedIds);
    // The repository omits instruments without `marketdata` rows, but
    // `valuePortfolio` requires an explicit entry for every listed position.
    // Each requested id without one gets `null` (no price, D6); returned closes
    // are kept as they are. Only requested ids get an entry: a price never
    // looked up stays absent, so the valuation fails instead of reporting the
    // position as unpriced (portfolio plan, section 5).
    closes = new Map(listedIds.map((id) => [id, found.get(id) ?? null]));
  }

  return { state, instruments, closes };
}
