// Unit test Fase 0b: createUserForPerson() — helper yang dipakai ulang Fase 1a.
// Pure function (generateTempPassword) + validasi role tanpa butuh DB.
import { ROLE_NAMES } from '../rbac/permissions.constants';
import { UsersService } from './users.service';

function makeService() {
  // PrismaService di-mock: createUserForPerson hanya memakai generateTempPassword
  // untuk bagian pure + validasi roleName sebelum menyentuh DB.
  const prisma = {} as never;
  return new UsersService(prisma);
}

describe('UsersService (Fase 0b)', () => {
  it('generateTempPassword menghasilkan 12 karakter aman', () => {
    const svc = makeService();
    const pw = svc.generateTempPassword();
    expect(pw).toHaveLength(12);
    expect(pw).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789]{12}$/);
  });

  it('createUserForPerson menolak role tidak dikenal tanpa menyentuh DB', async () => {
    const svc = makeService();
    await expect(
      svc.createUserForPerson({
        email: 'x@bimbel.test',
        name: 'X',
        roleName: 'BUKAN_ROLE' as never,
      }),
    ).rejects.toThrow('Role tidak dikenal.');
  });

  it('createUserForPerson menolak email duplikat akun AKTIF (transaksi rollback)', async () => {
    const svc = makeService();
    const fakeTx = {
      user: {
        findUnique: async () => ({ id: 'ada', isActive: true }),
        update: jest.fn(),
        create: jest.fn(),
      },
      role: { findUnique: async () => ({ id: 'role-id' }) },
      userRole: { create: jest.fn() },
    };
    (svc as unknown as { prisma: unknown }).prisma = {
      $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx),
    };
    await expect(
      svc.createUserForPerson({
        email: 'duplikat@bimbel.test',
        name: 'Duplikat',
        roleName: ROLE_NAMES.TUTOR,
        tempPassword: 'TempPass123!',
      }),
    ).rejects.toThrow('Email sudah dipakai akun aktif lain.');
    expect(fakeTx.user.create).not.toHaveBeenCalled();
    expect(fakeTx.userRole.create).not.toHaveBeenCalled();
  });

  it('createUserForPerson meliberasi email akun nonaktif (placeholder) lalu lanjut membuat user', async () => {
    const svc = makeService();
    const fakeTx = {
      user: {
        findUnique: async () => ({ id: 'hantu', isActive: false }),
        update: jest.fn(),
        create: jest.fn().mockResolvedValue({ id: 'user-baru', tempPassword: 'x' }),
      },
      role: { findUnique: async () => ({ id: 'role-id' }) },
      userRole: { create: jest.fn() },
    };
    (svc as unknown as { prisma: unknown }).prisma = {
      $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx),
    };
    await svc.createUserForPerson({
      email: 'dipakai@bimbel.test',
      name: 'Pendaftar Baru',
      roleName: ROLE_NAMES.TUTOR,
      tempPassword: 'TempPass123!',
    });
    // Email akun hantu ditulis ulang ke placeholder unik — email asli bebas.
    expect(fakeTx.user.update).toHaveBeenCalledWith({
      where: { id: 'hantu' },
      data: { email: 'nonaktif+hantu@placeholder.bimbelgfs' },
    });
    expect(fakeTx.user.create).toHaveBeenCalled();
  });

  it('createUserForPerson sukses membuat user + 1 role, kembalikan tempPassword', async () => {
    const svc = makeService();
    const fakeTx = {
      user: {
        findUnique: async () => null,
        create: async (args: { data: { email: string } }) => ({
          id: 'user-baru',
          email: args.data.email,
        }),
      },
      role: { findUnique: async () => ({ id: 'role-tutor' }) },
      userRole: { create: jest.fn(async () => ({})) },
    };
    (svc as unknown as { prisma: unknown }).prisma = {
      $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(fakeTx),
    };
    const res = await svc.createUserForPerson({
      email: 'tutorbaru@bimbel.test',
      name: 'Tutor Baru',
      roleName: ROLE_NAMES.TUTOR,
      tempPassword: 'TempPass123!',
    });
    expect(res).toEqual({
      userId: 'user-baru',
      email: 'tutorbaru@bimbel.test',
      tempPassword: 'TempPass123!',
    });
    expect(fakeTx.userRole.create).toHaveBeenCalledWith({
      data: { userId: 'user-baru', roleId: 'role-tutor' },
    });
  });
});
