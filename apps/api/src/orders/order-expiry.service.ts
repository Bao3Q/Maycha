import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { SEPAY_PAYMENT_TTL_MS } from '../payments/sepay.service';
import { OrderStatus } from './entities/order.entity';
import { OrdersService } from './orders.service';

/**
 * Dọn đơn bỏ dở: tồn kho bị trừ ngay khi tạo đơn, nên đơn PENDING /
 * PAYMENT_FAILED không bao giờ được thanh toán sẽ giữ kho mãi và làm menu
 * "hết hàng" ảo. Service này định kỳ hủy các đơn đó (trừ đơn đang có phiên
 * SePay còn hạn) và hoàn tồn kho.
 *
 * Chu kỳ 60 giây; thời hạn cấu hình bằng ORDER_PENDING_TTL_MINUTES (mặc định 10,
 * đặt 0 để tắt). Không có database (unit test in-memory) thì không chạy.
 */
@Injectable()
export class OrderExpiryService implements OnApplicationBootstrap, OnApplicationShutdown {
  private static readonly INTERVAL_MS = 60_000;
  private static readonly BATCH_SIZE = 50;
  private readonly logger = new Logger(OrderExpiryService.name);
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly ordersService: OrdersService,
    @Optional() @Inject(PrismaService) private readonly prisma?: PrismaService | null,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.prisma || this.ttlMinutes() <= 0) return;
    this.timer = setInterval(() => void this.cancelExpiredOrders(), OrderExpiryService.INTERVAL_MS);
    this.timer.unref?.();
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Hủy một lượt các đơn quá hạn; trả về số đơn đã hủy. */
  async cancelExpiredOrders(): Promise<number> {
    if (!this.prisma) return 0;
    const ttl = this.ttlMinutes();
    if (ttl <= 0) return 0;
    const now = Date.now();
    const createdBefore = new Date(now - ttl * 60_000);
    const sepayActiveSince = new Date(now - SEPAY_PAYMENT_TTL_MS);

    const candidates = await this.prisma.order.findMany({
      where: {
        status: { in: [OrderStatus.PENDING, OrderStatus.PAYMENT_FAILED] },
        createdAt: { lt: createdBefore },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: OrderExpiryService.BATCH_SIZE,
    });

    let cancelled = 0;
    for (const { id } of candidates) {
      try {
        if (await this.ordersService.cancelExpiredOrder(id, createdBefore, sepayActiveSince)) {
          cancelled++;
        }
      } catch (error) {
        this.logger.warn(`Không tự hủy được đơn #${id}: ${String(error)}`);
      }
    }
    if (cancelled > 0) this.logger.log(`Đã tự hủy ${cancelled} đơn quá hạn và hoàn tồn kho`);
    return cancelled;
  }

  private ttlMinutes(): number {
    const raw = process.env.ORDER_PENDING_TTL_MINUTES;
    const value = raw === undefined || raw === '' ? 10 : Number(raw);
    return Number.isFinite(value) ? value : 10;
  }
}
