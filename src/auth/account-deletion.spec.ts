jest.mock('@nestjs/common/utils/load-package.util', () => ({
  loadPackage: (pkg: string) => require(pkg),
}));
jest.mock('@nestjs/typeorm', () => ({
  InjectRepository: () => () => {},
}));

import { BadRequestException } from '@nestjs/common';
import { AuthService } from './auth.service';

describe('AuthService - assertUserEligibleForDeletion', () => {
  function buildAuthService(queryImpl: jest.Mock) {
    return new AuthService(
      {} as any, // userRepository
      {} as any, // collaboratorRepository
      {} as any, // jwtService
      {} as any, // mailerService
      { query: queryImpl } as any, // dataSource
    );
  }

  it('allows deletion when all 5 financial & operational checks return empty', async () => {
    const queryMock = jest.fn(async () => []);
    const service = buildAuthService(queryMock);

    await expect(service.assertUserEligibleForDeletion('user-1')).resolves.toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(5);
  });

  it('rejects deletion when owned or company store has commission debt', async () => {
    const queryMock = jest.fn(async (sql: string) => {
      if (sql.includes('accumulatedCommissionDebt')) {
        return [{ id: 'store-debt-1' }];
      }
      return [];
    });
    const service = buildAuthService(queryMock);

    await expect(service.assertUserEligibleForDeletion('user-1')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('rejects deletion when company subscription has debt or is suspended', async () => {
    const queryMock = jest.fn(async (sql: string) => {
      if (sql.includes('company_subscriptions')) {
        return [{ id: 'sub-1' }];
      }
      return [];
    });
    const service = buildAuthService(queryMock);

    await expect(service.assertUserEligibleForDeletion('user-1')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('rejects deletion when owned store has open disputes or pending installments', async () => {
    const queryMock = jest.fn(async (sql: string) => {
      if (sql.includes('order_disputes')) {
        return [{ id: 'order-1' }];
      }
      return [];
    });
    const service = buildAuthService(queryMock);

    await expect(service.assertUserEligibleForDeletion('user-1')).rejects.toThrow(
      BadRequestException,
    );
  });
});
