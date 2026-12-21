import { Module } from '@nestjs/common';
import { DataCollectionModule } from '../data-collection/data-collection.module';
import { DeploymentModule } from '../deployment/deployment.module';
import { TenantDiscoveryController } from './tenant-discovery.controller';
import { AutoAddByRangeService } from './auto-add-by-range.service';
import { TenantDiscoveryService } from './tenant-discovery.service';
import { VoiceCompareController } from './voice-compare.controller';
import { VoiceCompareService } from './voice-compare.service';

@Module({
  imports: [DeploymentModule, DataCollectionModule],
  controllers: [TenantDiscoveryController, VoiceCompareController],
  providers: [TenantDiscoveryService, AutoAddByRangeService, VoiceCompareService],
  // Design & Build's "Validate against tenant" triggers a targeted live
  // user check through this service - see BuildService.validateSite.
  exports: [TenantDiscoveryService],
})
export class TenantDiscoveryModule {}
