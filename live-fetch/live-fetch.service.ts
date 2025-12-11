import { Inject } from '@nestjs/common';
import {
  MC_FIXTURE_REPOSITORY,
  McFixtureRepositoryPort,
} from 'src/modules/mc-fixture/database/mc-fixture.repository.interface';
import { Cron } from '@nestjs/schedule';
import { ClsService } from 'nestjs-cls';
import { McFixtureDomainEntity } from 'src/modules/mc-fixture/domain/entities/mc-fixture.entity';
import { MC_FIXTURE_TYPE } from 'src/modules/mc-fixture/domain/enums/mc-fixtures-type.enum';
import { ID } from 'src/core/value-objects/id.value-object';
import { LoggerService } from 'src/modules/logger/logger.service';
import {
  USER_BETS_REPOSITORY,
  UserBetsRepositoryPort,
} from 'src/modules/user-bets/database/user-bets.repository.interface';
import { HandleFixturesService } from '../handle-fixtures/handle-fixtures.service';
import { ObjectId } from 'mongodb';
import { MC_FIXTURE_STATUS } from 'src/modules/mc-fixture/domain/enums/mc-fixture-status.enum';

export class LiveFetchService {
  constructor(
    @Inject(MC_FIXTURE_REPOSITORY)
    protected readonly mcFixtureRepo: McFixtureRepositoryPort,
    @Inject(USER_BETS_REPOSITORY)
    protected readonly userBetsRepo: UserBetsRepositoryPort,
    @Inject('LoggerService')
    protected readonly loggerService: LoggerService,
    @Inject('HandleFixturesService')
    protected readonly handleFixturesService: HandleFixturesService,
    private readonly cls: ClsService,
  ) {}

  @Cron('*/5 * * * * *')
  async liveFetch(): Promise<void> {
    const debugId = new ObjectId();

    try {
      const fixtures = await this.mcFixtureRepo.getLiveFixtures();

      if (fixtures.length === 0) {
        return;
      }

      await this.cls.run(() => {
        this.cls.set('executionContext', LiveFetchService.name);
        this.cls.set('debugId', debugId);

        return this.handleFixtures(fixtures);
      });
    } catch (error) {
      void this.loggerService.createISPreWriteLog({
        type: 'error',
        debugId,
        serviceName: LiveFetchService.name,
        stackTrace: error.stack,
        rawError: error,
      });
    }
  }

  private async handleFixtures(
    fixtures: McFixtureDomainEntity[],
  ): Promise<void> {
    const updatedFixturesDomainEntity =
      await this.handleFixturesService.handleFixtures(fixtures);

    await Promise.all([
      this.updateFixtures(updatedFixturesDomainEntity),
      this.handleFixturesBets(updatedFixturesDomainEntity),
    ]);
  }

  private async updateFixtures(
    updatedFixturesDomainEntity: Map<ID, McFixtureDomainEntity>,
  ): Promise<void> {
    const promises = Array.from(updatedFixturesDomainEntity).map(
      ([key, fixture]) => this.mcFixtureRepo.updateByIdOrThrow(key, fixture),
    );

    await Promise.all(promises);
  }

  private async handleFixturesBets(
    fixtures: Map<ID, McFixtureDomainEntity>,
  ): Promise<void> {
    const promises = [];

    fixtures.forEach((fixture, key) => {
      const fixtureId = key.value;
      const promise = this.handleFixtureBets(fixtureId, fixture);
      promises.push(promise);
    });

    await Promise.all(promises);
  }

  private async handleFixtureBets(
    fixtureId: string,
    fixture: McFixtureDomainEntity,
  ): Promise<void> {
    if (fixture.type !== MC_FIXTURE_TYPE.FINISHED) {
      return;
    }

    const winnerTeamId = this.getWinnerTeamId(fixture);

    await this.userBetsRepo.updateWinningBets(fixtureId, winnerTeamId);
  }

  private getWinnerTeamId(fixture: McFixtureDomainEntity): string | null {
    const [homeGoals, awayGoals] = this.getGoals(fixture);

    if (homeGoals > awayGoals) {
      return fixture.home.value.teamId.value;
    } else if (homeGoals < awayGoals) {
      return fixture.away.value.teamId.value;
    } else {
      return null;
    }
  }

  private getGoals(fixture: McFixtureDomainEntity) {
    if (fixture.status === MC_FIXTURE_STATUS.FT) {
      return [fixture.home.value.goals, fixture.away.value.goals];
    }

    return [
      fixture.score.value.fulltime.home || fixture.home.value.goals,
      fixture.score.value.fulltime.away || fixture.away.value.goals,
    ];
  }
}
