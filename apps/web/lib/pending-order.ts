/**
 * Đơn đã tạo nhưng chưa thanh toán xong. Lưu ở localStorage để khi khách sang
 * trang đơn rồi quay lại thanh toán tiếp, web dùng lại đúng đơn đó thay vì tạo
 * đơn mới (đơn cũ sẽ giữ tồn kho cho tới khi bị tự hủy).
 */
export interface PendingOrder {
  id: number;
  /** Giỏ hàng + mã giảm giá lúc tạo đơn; đổi giỏ hoặc mã thì phải tạo đơn mới. */
  cartKey: string;
}

const STORAGE_KEY = 'maycha_pending_order';

export function readPendingOrder(): PendingOrder | null {
  if (typeof window === 'undefined') return null;
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (
      value &&
      typeof value === 'object' &&
      Number.isSafeInteger((value as PendingOrder).id) &&
      typeof (value as PendingOrder).cartKey === 'string'
    ) {
      return value as PendingOrder;
    }
  } catch {
    // dữ liệu hỏng hoặc trình duyệt chặn storage: coi như không có đơn chờ
  }
  return null;
}

export function savePendingOrder(order: PendingOrder | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (order) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(order));
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // bỏ qua: chỉ mất khả năng dùng lại đơn, không ảnh hưởng thanh toán
  }
}
