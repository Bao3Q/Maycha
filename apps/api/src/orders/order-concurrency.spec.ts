import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { OrdersRepository } from './orders.repository';
import { OrdersService } from './orders.service';
import { ProductsService } from '../products/products.service';
import { PrismaService } from '../common/prisma.service';
import { OrderSize } from './dto/create-order.dto';
import { OrderStatus } from './entities/order.entity';

const item = { productId: '1', productName: 'Tea', size: OrderSize.S, qty: 1, unitPrice: 35000 };

describe('Order state and inventory regressions', () => {
  let repo: OrdersRepository;
  let products: ProductsService;
  let orders: OrdersService;
  beforeEach(() => {
    repo = new OrdersRepository();
    products = new ProductsService();
    orders = new OrdersService(repo, products);
  });

  /** Mô phỏng POST /payments thành công: chỉ hệ thống thanh toán được đặt PAID. */
  const markPaid = async (orderId: number) => {
    const current = await repo.findById(orderId);
    await repo.save({ ...current!, status: OrderStatus.PAID });
  };
  const PAYMENT_STATUSES = [OrderStatus.PAID, OrderStatus.PAYMENT_FAILED];

  it('rejects skipped steps and backwards transitions, then completes the main flow', async () => {
    const order = await orders.createOrder('u1', { items: [item] });
    await expect(orders.updateOrderStatus('admin', order.id, OrderStatus.READY, 'ADMIN')).rejects.toThrow(BadRequestException);
    await markPaid(order.id);
    for (const status of [OrderStatus.PREPARING, OrderStatus.READY, OrderStatus.COMPLETED]) {
      expect((await orders.updateOrderStatus('admin', order.id, status, 'ADMIN')).status).toBe(status);
    }
    for (const status of Object.values(OrderStatus)) {
      const expected = PAYMENT_STATUSES.includes(status) ? ForbiddenException : BadRequestException;
      await expect(orders.updateOrderStatus('admin', order.id, status, 'ADMIN')).rejects.toThrow(expected);
    }
    expect((await orders.findMyOrder('u1', order.id)).status).toBe(OrderStatus.COMPLETED);
  });

  it('customers cannot mark their own order as PAID or PAYMENT_FAILED', async () => {
    const order = await orders.createOrder('u1', { items: [item] });
    for (const status of PAYMENT_STATUSES) {
      await expect(orders.updateOrderStatus('u1', order.id, status)).rejects.toThrow(ForbiddenException);
    }
    expect((await orders.findMyOrder('u1', order.id)).status).toBe(OrderStatus.PENDING);
  });

  it('ADMIN cannot bypass payment by setting PAID either', async () => {
    const order = await orders.createOrder('u1', { items: [item] });
    await expect(orders.updateOrderStatus('admin', order.id, OrderStatus.PAID, 'ADMIN')).rejects.toThrow(ForbiddenException);
  });

  it('customers cannot advance preparation steps; only ADMIN can', async () => {
    const order = await orders.createOrder('u1', { items: [item] });
    await markPaid(order.id);
    await expect(orders.updateOrderStatus('u1', order.id, OrderStatus.PREPARING)).rejects.toThrow(ForbiddenException);
    expect((await orders.updateOrderStatus('admin', order.id, OrderStatus.PREPARING, 'ADMIN')).status).toBe(OrderStatus.PREPARING);
  });

  it('customers can cancel an unpaid order but not a paid one', async () => {
    const unpaid = await orders.createOrder('u1', { items: [item] });
    expect((await orders.updateOrderStatus('u1', unpaid.id, OrderStatus.CANCELLED)).status).toBe(OrderStatus.CANCELLED);
    const paid = await orders.createOrder('u1', { items: [item] });
    await markPaid(paid.id);
    await expect(orders.updateOrderStatus('u1', paid.id, OrderStatus.CANCELLED)).rejects.toThrow(ForbiddenException);
    expect((await orders.updateOrderStatus('admin', paid.id, OrderStatus.CANCELLED, 'ADMIN')).status).toBe(OrderStatus.CANCELLED);
  });

  it("customers cannot change another customer's order", async () => {
    const order = await orders.createOrder('u1', { items: [item] });
    await expect(orders.updateOrderStatus('u2', order.id, OrderStatus.CANCELLED)).rejects.toThrow(NotFoundException);
  });

  it('concurrent cancellation restores stock exactly once', async () => {
    products.setStockForTest('1', 3);
    const order = await orders.createOrder('u1', { items: [item] });
    const results = await Promise.allSettled(Array.from({ length: 10 }, () =>
      orders.updateOrderStatus('u1', order.id, OrderStatus.CANCELLED)));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(products.findOne('1')?.stock).toBe(3);
  });

  it('rollback of a failed reservation preserves another successful reservation', async () => {
    products.setStockForTest('1', 3);
    let rejectSave!: (error: Error) => void;
    const pendingSave = new Promise<void>((_, reject) => { rejectSave = reject; });
    const failed = products.withStockReservation([{ productId: '1', qty: 1 }], () => pendingSave);
    const assertion = expect(failed).rejects.toThrow('storage failure');
    const successful = orders.createOrder('u2', { items: [item] });
    rejectSave(new Error('storage failure'));
    await assertion;
    await successful;
    expect(products.findOne('1')?.stock).toBe(2);
    expect(await orders.findMyOrders('u2')).toHaveLength(1);
  });

  it('Prisma path rejects a stale version without creating an order', async () => {
    const tx = {
      product: {
        findUnique: jest.fn().mockResolvedValue({ id: '1', name: 'Tea', stock: 3, version: 7 }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      order: { create: jest.fn() },
    };
    const prisma = { $transaction: async (operation: (client: typeof tx) => Promise<unknown>) => operation(tx) };
    orders = new OrdersService(repo, products, prisma as unknown as PrismaService);
    await expect(orders.createOrder('u1', { items: [item] })).rejects.toThrow(ConflictException);
    expect(tx.product.updateMany).toHaveBeenCalledWith({
      where: { id: '1', version: 7, stock: { gte: 1 } },
      data: { stock: { decrement: 1 }, version: { increment: 1 } },
    });
    expect(tx.order.create).not.toHaveBeenCalled();
  });
});
