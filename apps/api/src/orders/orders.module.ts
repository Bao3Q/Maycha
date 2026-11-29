import { Module } from '@nestjs/common';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { OrdersRepository } from './orders.repository';
import { OrderExpiryService } from './order-expiry.service';
import { JwtAuthGuard } from '../common/auth/jwt-auth.guard';
import { DemoController } from '../dev/demo.controller';
import { ProductsModule } from '../products/products.module';

@Module({
  imports: [ProductsModule],
  // DemoController tự trả 404 khi ENABLE_DEMO_SEED khác "true".
  controllers: [OrdersController, DemoController],
  providers: [OrdersService, OrdersRepository, OrderExpiryService, JwtAuthGuard],
  exports: [OrdersService, OrdersRepository],
})
export class OrdersModule {}
