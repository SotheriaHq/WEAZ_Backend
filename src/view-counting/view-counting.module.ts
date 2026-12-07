import { Global, Module } from '@nestjs/common';
import { ViewCountingService } from './view-counting.service';

@Global()
@Module({
  providers: [ViewCountingService],
  exports: [ViewCountingService],
})
export class ViewCountingModule {}
