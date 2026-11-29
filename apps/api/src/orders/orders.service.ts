import {
  Injectable,
  Inject,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { OrdersRepository } from './orders.repository';
import { OrderResponseDto, toOrderResponse } from './dto/order-response.dto';
import { CreateOrderDto } from './dto/create-order.dto';
import { Order, OrderStatus, assertTransition } from './entities/order.entity';
import { ProductsService } from '../products/products.service';
import { PrismaService } from '../common/prisma.service';
import type { UserRole } from '../auth/entities/user.entity';
import type { Prisma } from '@prisma/client';

/** Trạng thái chỉ hệ thống thanh toán (POST /payments) được đặt. */
const PAYMENT_STATUSES = new Set<OrderStatus>([
  OrderStatus.PAID,
  OrderStatus.PAYMENT_FAILED,
]);

/** Đơn đã thanh toán / đang xử lý: khách không được tự huỷ. */
const CUSTOMER_LOCKED_STATUSES = new Set<OrderStatus>([
  OrderStatus.PAID,
  OrderStatus.PREPARING,
  OrderStatus.READY,
]);

/**
 * Kiểm tra quyền chuyển trạng thái (chạy trước assertTransition):
 * - Không ai được đặt PAID / PAYMENT_FAILED qua endpoint này.
 * - Khách chỉ được huỷ đơn chưa thanh toán; tiến độ pha chế do ADMIN cập nhật.
 */
export function assertCanChangeStatus(
  role: UserRole,
  currentStatus: OrderStatus,
  nextStatus: OrderStatus,
): void {
  if (PAYMENT_STATUSES.has(nextStatus)) {
    throw new ForbiddenException(
      'Trạng thái thanh toán chỉ được cập nhật qua POST /payments',
    );
  }
  if (role === 'ADMIN') return;
  if (nextStatus !== OrderStatus.CANCELLED) {
    throw new ForbiddenException('Chỉ nhân viên được cập nhật tiến độ đơn hàng');
  }
  if (CUSTOMER_LOCKED_STATUSES.has(currentStatus)) {
    throw new ForbiddenException(
      'Đơn đã thanh toán, vui lòng liên hệ nhân viên để huỷ',
    );
  }
}

/** Danh sách mã giảm giá hợp lệ. */
export const VALID_VOUCHERS: Record<string, (subtotal: number) => number> = {
  MAYCHA10: (subtotal) => Math.round(subtotal * 0.1), // Giảm 10%
  BREWLITE20: (subtotal) => Math.min(20000, subtotal), // Giảm 20.000đ
};

const VALID_TOPPINGS = new Set(['Trân châu', 'Kem']);
const SIZE_SURCHARGE: Record<string, number> = { S: 0, M: 5000, L: 10000 };
const TOPPING_SURCHARGE = 5000;

/** Số lần đọc lại tồn kho khi thua optimistic lock trước khi trả 409. */
const STOCK_RESERVE_ATTEMPTS = 10;

@Injectable()
export class OrdersService {
  constructor(
    private readonly ordersRepository: OrdersRepository,
    @Optional() private readonly productsService?: ProductsService,
    @Optional()
    @Inject(PrismaService)
    private readonly prisma?: PrismaService | null,
  ) {}

  /** GET /orders/me – lịch sử đơn của user đang đăng nhập (mới nhất trước). */
  async findMyOrders(userId: string): Promise<OrderResponseDto[]> {
    return (await this.ordersRepository.findByUserId(userId)).map(
      toOrderResponse,
    );
  }

  /** POST /orders – Tạo đơn hàng mới với trạng thái PENDING. */
  async createOrder(
    userId: string,
    createOrderDto: CreateOrderDto,
  ): Promise<OrderResponseDto> {
    if (!createOrderDto.items || createOrderDto.items.length === 0) {
      throw new BadRequestException('Giỏ hàng không được để trống');
    }

    for (const item of createOrderDto.items) {
      if (
        !item.productId ||
        !Number.isSafeInteger(item.qty) ||
        item.qty <= 0 ||
        !Object.hasOwn(SIZE_SURCHARGE, item.size) ||
        (item.toppings ?? []).some((topping) => !VALID_TOPPINGS.has(topping)) ||
        new Set(item.toppings ?? []).size !== (item.toppings ?? []).length
      ) {
        throw new BadRequestException(
          'Thông tin sản phẩm trong đơn không hợp lệ',
        );
      }
    }

    // Never trust product name or price supplied by the browser. Resolve the
    // catalog item and calculate the final unit price on the server.
    const catalog = this.productsService ?? new ProductsService(this.prisma);
    const normalizedItems = await Promise.all(
      createOrderDto.items.map(async (item) => {
        const product = await catalog.findOneFromStorage(item.productId);
        if (!product) {
          throw new NotFoundException(
            `Sản phẩm với ID ${item.productId} không tồn tại`,
          );
        }
        const toppings = item.toppings ? [...item.toppings] : [];
        const unitPrice =
          product.price +
          SIZE_SURCHARGE[item.size] +
          toppings.length * TOPPING_SURCHARGE;
        return {
          ...item,
          productName: product.name,
          unitPrice,
          toppings,
        };
      }),
    );

    const subtotal = normalizedItems.reduce((sum, item) => {
      const lineTotal = item.unitPrice * item.qty;
      const nextSubtotal = sum + lineTotal;
      if (
        !Number.isSafeInteger(lineTotal) ||
        !Number.isSafeInteger(nextSubtotal)
      ) {
        throw new BadRequestException('Tổng tiền đơn hàng không hợp lệ');
      }
      return nextSubtotal;
    }, 0);

    // Validate the voucher before reserving any inventory.
    let discountAmount = 0;
    let voucherCode: string | undefined;
    if (createOrderDto.voucherCode) {
      const code = createOrderDto.voucherCode.trim().toUpperCase();
      const calculateDiscount = Object.hasOwn(VALID_VOUCHERS, code)
        ? VALID_VOUCHERS[code]
        : undefined;
      if (!calculateDiscount) {
        throw new BadRequestException(`Mã giảm giá "${code}" không hợp lệ`);
      }
      discountAmount = calculateDiscount(subtotal);
      voucherCode = code;
    }

    const total = Math.max(0, subtotal - discountAmount);

    if (this.prisma) {
      const quantities = this.aggregateQuantities({
        ...createOrderDto,
        items: normalizedItems,
      });
      const createdOrderId = await this.prisma.$transaction(async (tx) => {
        // Consistent lock order avoids deadlocks for carts with reversed items.
        for (const [productId, qty] of [...quantities].sort(([a], [b]) => a.localeCompare(b))) {
          await this.reserveProductStock(tx, productId, qty);
        }

        const created = await tx.order.create({
          data: {
            userId,
            status: OrderStatus.PENDING,
            subtotal,
            discountAmount,
            voucherCode,
            total,
            items: {
              create: normalizedItems.map((item) => ({
                productId: item.productId,
                productName: item.productName,
                size: item.size,
                toppings: item.toppings ? [...item.toppings] : [],
                qty: item.qty,
                unitPrice: item.unitPrice,
                lineTotal: item.unitPrice * item.qty,
              })),
            },
          },
        });
        return created.id;
      });
      const saved = await this.ordersRepository.findById(createdOrderId);
      if (!saved) {
        throw new NotFoundException('Không tìm thấy đơn hàng vừa tạo');
      }
      return toOrderResponse(saved);
    }

    const createAndSaveOrder = async (): Promise<OrderResponseDto> => {
      const orderId = this.ordersRepository.nextId();
      const now = new Date();
      const items = normalizedItems.map((itemDto) => ({
        id: this.ordersRepository.nextItemIdValue(),
        orderId,
        productId: itemDto.productId,
        productName: itemDto.productName,
        size: itemDto.size,
        toppings: itemDto.toppings ? [...itemDto.toppings] : [],
        qty: itemDto.qty,
        unitPrice: itemDto.unitPrice,
        lineTotal: itemDto.unitPrice * itemDto.qty,
      }));

      const newOrder: Order = {
        id: orderId,
        userId,
        status: OrderStatus.PENDING,
        subtotal,
        discountAmount,
        voucherCode,
        total,
        createdAt: now,
        updatedAt: now,
        items,
      };

      return toOrderResponse(await this.ordersRepository.save(newOrder));
    };

    if (!this.productsService) {
      return await createAndSaveOrder();
    }

    return this.productsService.withStockReservation(
      normalizedItems.map(({ productId, qty }) => ({ productId, qty })),
      createAndSaveOrder,
    );
  }

  /**
   * PATCH /orders/:id/status – Chuyển trạng thái đơn hàng.
   * Kiểm tra quyền (assertCanChangeStatus) rồi đến máy trạng thái
   * (assertTransition); nếu hủy đơn (CANCELLED) thì hoàn tồn kho.
   * ADMIN được thao tác trên đơn của mọi khách; khách chỉ thấy đơn của mình.
   */
  async updateOrderStatus(
    userId: string,
    orderId: number,
    nextStatus: OrderStatus,
    role: UserRole = 'CUSTOMER',
  ): Promise<OrderResponseDto> {
    const isAdmin = role === 'ADMIN';
    const order = await this.ordersRepository.findById(orderId);
    if (!order || (!isAdmin && order.userId !== userId)) {
      throw new NotFoundException(`Không tìm thấy đơn hàng #${orderId}`);
    }

    // Chặn khách tự đặt PAID / tự cập nhật tiến độ, rồi chặn chuyển trạng thái sai.
    assertCanChangeStatus(role, order.status, nextStatus);
    assertTransition(order.status, nextStatus);

    if (this.prisma) {
      await this.prisma.$transaction(async (tx) => {
        const current = await tx.order.findUnique({
          where: { id: orderId },
          include: { items: true },
        });
        if (!current || (!isAdmin && current.userId !== userId)) {
          throw new NotFoundException(`Không tìm thấy đơn hàng #${orderId}`);
        }
        assertCanChangeStatus(role, current.status as OrderStatus, nextStatus);
        assertTransition(current.status as OrderStatus, nextStatus);

        if (nextStatus === OrderStatus.CANCELLED) {
          await this.restoreStock(tx, current.items);
          if (current.status === OrderStatus.PAID) {
            await this.refundPaidOrder(tx, orderId, current.userId);
          }
        }

        const updated = await tx.order.updateMany({
          where: { id: orderId, status: current.status },
          data: { status: nextStatus },
        });
        if (updated.count !== 1) {
          throw new ConflictException(
            'Trạng thái đơn hàng vừa được thay đổi, vui lòng thử lại',
          );
        }
      });
      const updated = await this.ordersRepository.findById(orderId);
      if (!updated) {
        throw new NotFoundException(`Không tìm thấy đơn hàng #${orderId}`);
      }
      return toOrderResponse(updated);
    }

    const expectedStatus = order.status;
    const saveStatus = async (): Promise<Order> => {
      order.status = nextStatus;
      order.updatedAt = new Date();
      return this.ordersRepository.saveStatus(order, expectedStatus);
    };

    if (nextStatus === OrderStatus.CANCELLED && this.productsService) {
      return toOrderResponse(
        await this.productsService.withStockRestoration(
          order.items.map(({ productId, qty }) => ({ productId, qty })),
          saveStatus,
        ),
      );
    }

    return toOrderResponse(await saveStatus());
  }

  /**
   * GET /orders/:id – chi tiết một đơn cho màn hình xác nhận.
   * Đơn của người khác được xử lý như không tồn tại (404) để không lộ thông tin.
   */
  async findMyOrder(
    userId: string,
    orderId: number,
  ): Promise<OrderResponseDto> {
    const order = await this.ordersRepository.findById(orderId);
    if (!order || order.userId !== userId) {
      throw new NotFoundException(`Không tìm thấy đơn hàng #${orderId}`);
    }
    return toOrderResponse(order);
  }

  /**
   * Tự hủy một đơn bỏ dở (dùng bởi OrderExpiryService). Mọi điều kiện được kiểm
   * tra lại trong transaction và cập nhật có điều kiện theo status, nên đơn vừa
   * được thanh toán (hoặc vừa mở lại phiên SePay) không bao giờ bị hủy nhầm.
   */
  async cancelExpiredOrder(
    orderId: number,
    createdBefore: Date,
    sepayActiveSince: Date,
  ): Promise<boolean> {
    if (!this.prisma) return false;
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.order.findFirst({
        where: {
          id: orderId,
          status: { in: [OrderStatus.PENDING, OrderStatus.PAYMENT_FAILED] },
          createdAt: { lt: createdBefore },
          payments: {
            none: { method: 'SEPAY', success: false, createdAt: { gt: sepayActiveSince } },
          },
        },
        include: { items: true },
      });
      if (!current) return false;
      const updated = await tx.order.updateMany({
        where: { id: orderId, status: current.status },
        data: { status: OrderStatus.CANCELLED },
      });
      if (updated.count !== 1) return false;
      await this.restoreStock(tx, current.items);
      return true;
    });
  }

  /** Hoàn tồn kho theo thứ tự id đã sort, nhất quán với luồng trừ kho. */
  private async restoreStock(
    tx: Prisma.TransactionClient,
    items: Array<{ productId: string; qty: number }>,
  ): Promise<void> {
    const quantities = new Map<string, number>();
    for (const item of items) {
      quantities.set(item.productId, (quantities.get(item.productId) ?? 0) + item.qty);
    }
    for (const [productId, qty] of [...quantities].sort(([a], [b]) => a.localeCompare(b))) {
      await tx.product.update({
        where: { id: productId },
        data: { stock: { increment: qty }, version: { increment: 1 } },
      });
    }
  }

  /**
   * Hủy đơn đã thanh toán: thu hồi điểm đã cộng cho đơn và đánh dấu giao dịch
   * là đã hoàn tiền (cổng thanh toán mô phỏng nên hoàn tiền ngay).
   */
  private async refundPaidOrder(
    tx: Prisma.TransactionClient,
    orderId: number,
    userId: string,
  ): Promise<void> {
    const paid = await tx.payment.findMany({ where: { orderId, success: true } });
    for (const payment of paid) {
      const result =
        payment.result && typeof payment.result === 'object' && !Array.isArray(payment.result)
          ? (payment.result as Prisma.JsonObject)
          : {};
      if (result.refunded === true) continue;
      const earned = typeof result.earnedLoyaltyPoints === 'number' ? result.earnedLoyaltyPoints : 0;
      let revoked = 0;
      if (earned > 0) {
        const user = await tx.user.findUnique({ where: { id: userId }, select: { loyaltyPoints: true } });
        revoked = Math.min(earned, user?.loyaltyPoints ?? 0);
        if (revoked > 0) {
          await tx.user.update({
            where: { id: userId },
            data: { loyaltyPoints: { decrement: revoked } },
          });
        }
      }
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          result: {
            ...result,
            refunded: true,
            revokedLoyaltyPoints: revoked,
            refundedAt: new Date().toISOString(),
          },
        },
      });
    }
  }

  /**
   * Optimistic lock trên Product.version. Thua vì người khác vừa đổi version thì
   * đọc lại và thử tiếp: còn đủ hàng vẫn mua được, hết hàng thì báo 400.
   * Chỉ trả 409 khi tranh chấp kéo dài quá số lần thử.
   */
  private async reserveProductStock(
    tx: Prisma.TransactionClient,
    productId: string,
    qty: number,
  ): Promise<void> {
    for (let attempt = 0; attempt < STOCK_RESERVE_ATTEMPTS; attempt++) {
      const product = await tx.product.findUnique({ where: { id: productId } });
      if (!product) {
        throw new NotFoundException(`Sản phẩm với ID ${productId} không tồn tại`);
      }
      if (product.stock < qty) {
        throw new BadRequestException(
          `Sản phẩm "${product.name}" không đủ số lượng tồn kho (còn ${product.stock}, yêu cầu ${qty})`,
        );
      }
      const updated = await tx.product.updateMany({
        where: { id: productId, version: product.version, stock: { gte: qty } },
        data: { stock: { decrement: qty }, version: { increment: 1 } },
      });
      if (updated.count === 1) return;
    }
    throw new ConflictException(
      'Tồn kho sản phẩm đang thay đổi liên tục, vui lòng thử lại',
    );
  }

  private aggregateQuantities(
    createOrderDto: CreateOrderDto,
  ): Map<string, number> {
    const quantities = new Map<string, number>();
    for (const { productId, qty } of createOrderDto.items) {
      const totalQty = (quantities.get(productId) ?? 0) + qty;
      if (!Number.isSafeInteger(totalQty)) {
        throw new BadRequestException('Tổng số lượng sản phẩm không hợp lệ');
      }
      quantities.set(productId, totalQty);
    }
    return quantities;
  }
}
