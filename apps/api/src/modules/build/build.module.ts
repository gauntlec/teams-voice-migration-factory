import { BrandingModule } from '../branding/branding.module';
import { Module } from '@nestjs/common';
import { TenantDiscoveryModule } from '../tenant-discovery/tenant-discovery.module';
import { DeploymentModule } from '../deployment/deployment.module';
import { MailModule } from '../../mail/mail.module';
import { DataCollectionModule } from '../data-collection/data-collection.module';
import { FilesModule } from '../files/files.module';
import { BuildController } from './build.controller';
import { BuildE911Controller } from './build-e911.controller';
import { BuildE911Service } from './build-e911.service';
import { BuildE911PoliciesService } from './build-e911-policies.service';
import { BuildIssuesEmailService } from './build-issues-email.service';
import { BuildService } from './build.service';
import { BuildValidationService } from './build-validation.service';

@Module({
  // TenantDiscoveryModule: the targeted live user check "Validate against
  // tenant" can trigger. DeploymentModule: DeploymentDocumentService, reused
  // for the Resource Account Request document. FilesModule: stores it.
  // DataCollectionModule: a UPN fixed in Design & Build is changed in Site Data too.
  imports: [BrandingModule, TenantDiscoveryModule, DeploymentModule, FilesModule, MailModule, DataCollectionModule],
  controllers: [BuildController, BuildE911Controller],
  providers: [BuildService, BuildValidationService, BuildIssuesEmailService, BuildE911Service, BuildE911PoliciesService],
  exports: [BuildService],
})
export class BuildModule {}
