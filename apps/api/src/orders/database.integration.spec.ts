import { ConflictException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../common/prisma.service';
import { OrdersRepository } from './orders.repository';
import { OrdersService } from './orders.service';
import { OrderExpiryService } from './order-expiry.service';
import { ProductsService } from '../products/products.service';
import { PaymentsService } from '../payments/payments.service';
import { OrderSize } from './dto/create-order.dto';

/**
 * Integration test trên PostgreSQL thật (CI đã dựng sẵn DB và chạy migration).
 * Không có DATABASE_URL thì bỏ qua để `npm test` vẫn chạy được trên máy không có DB.
 */
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('Nghiệp vụ đơn hàng trên PostgreSQL thật', () => {
  let prisma: PrismaService;
  let orders: OrdersService;
  let payments: PaymentsService;
  let expiry: OrderExpiryService;

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    const repo = new OrdersRepository(prisma);
    orders = new OrdersService(repo, new ProductsService(prisma), prisma);
    payments = new PaymentsService(repo, prisma);
    expiry = new OrderExpiryService(orders, prisma);
  });
  afterAll(async () => prisma.$disconnect());

  const newUser = async () =>
    (await prisma.user.create({
      data: { email: `it.${randomUUID()}@maycha.test`, passwordHash: 'x' },
    })).id;
  const newProduct = async (stock: number, price = 45000) =>
    (await prisma.product.create({
      data: { id: `it-${randomUUID()}`, name: 'Món test', price, imageUrl: '/x.jpg', stock },
    })).id;
  const item = (productId: string, qty = 1) => ({ productId, size: OrderSize.S, qty });
  const stockOf = async (id: string) =>
    (await prisma.product.findUniqueOrThrow({ where: { id } })).stock;
  const pointsOf = async (id: string) =>
    (await prisma.user.findUniqueOrThrow({ where: { id } })).loyaltyPoints;

  it('ADMIN hủy đơn đã thanh toán: hoàn kho, thu hồi điểm đã cộng, đánh dấu đã hoàn tiền', async () => {
    const userId = await newUser();
    const productId = await newProduct(10);
    const order = await orders.createOrder(userId, { items: [item(productId, 3)] }); // 135.000đ
    const paid = await payments.processPayment(userId, { orderId: order.id, method: 'WALLET', idempotencyKey: randomUUID() });
    expect(paid.earnedLoyaltyPoints).toBe(13);
    expect(await pointsOf(userId)).toBe(13);

    await orders.updateOrderStatus('admin', order.id, 'CANCELLED' as never, 'ADMIN');

    expect(await stockOf(productId)).toBe(10);
    expect(await pointsOf(userId)).toBe(0);
    const payment = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id, success: true } });
    expect(payment.result).toMatchObject({ refunded: true, revokedLoyaltyPoints: 13 });
  });

  it('thanh toán lại đơn đã PAID bằng khóa mới: báo 409, không ghi thêm giao dịch thành công', async () => {
    const userId = await newUser();
    const order = await orders.createOrder(userId, { items: [item(await newProduct(5))] });
    await payments.processPayment(userId, { orderId: order.id, method: 'WALLET', idempotencyKey: randomUUID() });
    await expect(
      payments.processPayment(userId, { orderId: order.id, method: 'CARD', idempotencyKey: randomUUID() }),
    ).rejects.toThrow(ConflictException);
    expect(await prisma.payment.count({ where: { orderId: order.id, success: true } })).toBe(1);
    expect(await pointsOf(userId)).toBe(4);
  });

  it('nhiều khách tranh hàng: bán đúng hết số tồn kho, không từ chối nhầm khi còn hàng', async () => {
    const productId = await newProduct(3);
    const users = await Promise.all(Array.from({ length: 8 }, newUser));
    const results = await Promise.allSettled(
      users.map((userId) => orders.createOrder(userId, { items: [item(productId)] })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(await stockOf(productId)).toBe(0);
  });

  it('tự hủy đơn bỏ dở quá hạn và hoàn kho; giữ đơn mới và đơn đang có QR SePay còn hạn', async () => {
    const userId = await newUser();
    const productId = await newProduct(10);
    const stale = await orders.createOrder(userId, { items: [item(productId, 2)] });
    const failed = await orders.createOrder(userId, { items: [item(productId, 1)] });
    await payments.processPayment(userId, { orderId: failed.id, method: 'FAIL', idempotencyKey: randomUUID() });
    const withQr = await orders.createOrder(userId, { items: [item(productId, 1)] });
    await prisma.payment.create({
      data: {
        userId, orderId: withQr.id, idempotencyKey: `sepay:${withQr.id}`, amount: withQr.total,
        method: 'SEPAY', success: false, requestFingerprint: '{}', result: {},
      },
    });
    const fresh = await orders.createOrder(userId, { items: [item(productId, 1)] });
    const old = new Date(Date.now() - 30 * 60_000);
    await prisma.order.updateMany({ where: { id: { in: [stale.id, failed.id, withQr.id] } }, data: { createdAt: old } });
    expect(await stockOf(productId)).toBe(5);

    await expiry.cancelExpiredOrders();

    const statuses = Object.fromEntries(
      (await prisma.order.findMany({ where: { id: { in: [stale.id, failed.id, withQr.id, fresh.id] } } }))
        .map((o) => [o.id, o.status]),
    );
    expect(statuses).toEqual({
      [stale.id]: 'CANCELLED',
      [failed.id]: 'CANCELLED',
      [withQr.id]: 'PENDING',
      [fresh.id]: 'PENDING',
    });
    expect(await stockOf(productId)).toBe(8);
  });
});
