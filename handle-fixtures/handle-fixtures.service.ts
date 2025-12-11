import { Inject, Injectable } from '@nestjs/common';
import { FootballApiAdapter } from 'src/infrastructure/external/adapters/football-api/football-api.adapter.interface';
import {
  McFixtureDomainEntity,
  McFixtureDomainProps,
} from 'src/modules/mc-fixture/domain/entities/mc-fixture.entity';
import {
  FixtureEventPlayer,
  GetFixtureResponse,
  FixtureLineup,
  FixturePlayersStatistic,
  FixturePlayerInfo,
  PlayersStatisticPlayer,
  FixtureEvents,
  Team,
} from 'src/infrastructure/external/dtos/response/football-api/get-fixture.response.dto';
import { DateTimeVO } from 'src/core/value-objects/date-time.value-object';
import { mapFixtureStatusToType } from 'src/modules/mc-fixture/domain/utils/map-fixture-status-to-type.utils';
import {
  EventVO,
  TeamInfoVO,
} from 'src/modules/mc-fixture/domain/value-objects';
import { MC_EVENT_DETAIL } from 'src/modules/mc-fixture/domain/enums/mc-event-detail.enum';
import {
  PlayerInfo,
  Statistic,
  TeamInfo,
} from 'src/interface-adapters/interfaces/fixture/fixture.interface';
import { MC_FIXTURE_STATUS } from 'src/modules/mc-fixture/domain/enums/mc-fixture-status.enum';
import { AdditionalTimeVO } from 'src/modules/mc-fixture/domain/value-objects/additional-time.value-object';
import { MC_FIXTURE_TYPE } from 'src/modules/mc-fixture/domain/enums/mc-fixtures-type.enum';
import { MC_PLAYER_REPOSITORY } from 'src/modules/mc-player/database/mc-player.repository.interface';
import { McPlayerDomainEntity } from 'src/modules/mc-player/domain/entities/mc-player.entity';
import { ID } from 'src/core/value-objects/id.value-object';
import { LoggerService } from 'src/modules/logger/logger.service';
import { McPlayerRepository } from 'src/modules/mc-player/database/mc-player.repository';
import { ScoreVO } from 'src/modules/mc-fixture/domain/value-objects/score.value-object';

interface FixturePlayer {
  team: TeamInfo;
  player: PlayerInfo;
}

interface TeamsMatchStats {
  home: TeamMatchStats;
  away: TeamMatchStats;
}

interface TeamMatchStats {
  goals: number;
  shotOutPenalties: number;
}
@Injectable()
export class HandleFixturesService {
  constructor(
    @Inject(MC_PLAYER_REPOSITORY)
    protected readonly mcPlayerRepo: McPlayerRepository,
    @Inject('FootballApiAdapter')
    protected readonly footballApiAdapter: FootballApiAdapter,
    @Inject('LoggerService')
    protected readonly loggerService: LoggerService,
  ) {}

  private readonly CHUNK_SIZE = 20; //20 ids per request is max for football-api

  async handleFixtures(
    fixtures: McFixtureDomainEntity[],
  ): Promise<Map<ID, McFixtureDomainEntity>> {
    for (let i = 0; i < fixtures.length; i += this.CHUNK_SIZE) {
      const fixturesChunk = fixtures.slice(i, i + this.CHUNK_SIZE);

      const fixturesChunkExternalIds = fixturesChunk.map(
        (fixture) => fixture.apiId,
      );

      const rawFixtures = await this.footballApiAdapter.getFixtures(
        {
          ids: fixturesChunkExternalIds,
        },
        true,
      );
      const matchesPlayers = await this.handleFixturesPlayers(
        fixtures,
        rawFixtures,
      );

      const updatedFixturesDomainEntity = this.mapRawFixturesToDomainEntities(
        fixturesChunk,
        rawFixtures,
        matchesPlayers,
      );

      return updatedFixturesDomainEntity;
    }
  }

  private async handleFixturesPlayers(
    fixtures: McFixtureDomainEntity[],
    rawFixtures: GetFixtureResponse[],
  ): Promise<Map<string, FixturePlayer[]>> {
    const matchPlayers = new Map<string, FixturePlayer[]>();

    const promises = fixtures.map(async (fixture) => {
      const rawFixture = rawFixtures.find(
        (rawFixture) => rawFixture.fixture.id === fixture.apiId,
      );

      if (rawFixture) {
        const fixturePlayers = await this.handleFixturePlayers(
          fixture,
          rawFixture,
        );

        matchPlayers.set(fixture.id.value, fixturePlayers);
      }
    });

    await Promise.all(promises);

    return matchPlayers;
  }

  private async handleFixturePlayers(
    fixture: McFixtureDomainEntity,
    rawFixture: GetFixtureResponse,
  ): Promise<FixturePlayer[]> {
    const [homePlayers, awayPlayers] = await Promise.all([
      this.handleTeamPlayers(
        fixture.home.value,
        fixture.home.value.playersInfo,
        rawFixture,
      ),
      this.handleTeamPlayers(
        fixture.away.value,
        fixture.away.value.playersInfo,
        rawFixture,
      ),
    ]);

    return [...homePlayers, ...awayPlayers];
  }

  private async handleTeamPlayers(
    team: TeamInfo,
    playersInfo: PlayerInfo[],
    rawFixture: GetFixtureResponse,
  ): Promise<FixturePlayer[]> {
    let players = [] as FixturePlayer[];

    playersInfo.forEach((player) => {
      players.push({
        team,
        player,
      });
    });

    const lineup = rawFixture?.lineups.find(
      (lineup) => lineup.team.id === team.teamApiId,
    );

    if (this.lineupIsNeeded(lineup)) {
      players = await this.handleLineup(lineup, players, team);
    }

    const teamPlayersStatistics = rawFixture?.players.find(
      (playersStatistics) => playersStatistics.team.id === team.teamApiId,
    );
    if (teamPlayersStatistics) {
      players = await this.handlePlayersStatistics(
        teamPlayersStatistics,
        players,
        team,
      );
    }

    return players;
  }

  private lineupIsNeeded(lineup: FixtureLineup | undefined) {
    if (!lineup) {
      return false;
    }

    return true;
  }

  private async handleLineup(
    lineup: FixtureLineup,
    players: FixturePlayer[],
    team: TeamInfo,
  ): Promise<FixturePlayer[]> {
    let updatedPlayers = [...players];

    if (!lineup.startXI) {
      return updatedPlayers;
    }

    for (const lineupPlayer of lineup.startXI) {
      const existingPlayer = updatedPlayers.find(
        (player) => player.player.playerApiId === lineupPlayer.player.id,
      );

      if (existingPlayer) {
        updatedPlayers = this.updateExistingPlayer(
          updatedPlayers,
          existingPlayer,
          lineupPlayer,
        );
      } else {
        updatedPlayers = await this.addNewLineupPlayer(
          updatedPlayers,
          lineupPlayer,
          team,
        );
      }
    }

    return updatedPlayers;
  }

  private updateExistingPlayer(
    players: FixturePlayer[],
    existingPlayer: FixturePlayer,
    lineupPlayer: FixturePlayerInfo,
  ): FixturePlayer[] {
    return players.map((player) =>
      player.player.playerApiId === existingPlayer.player.playerApiId
        ? {
            ...player,
            player: {
              ...player.player,
              pos: lineupPlayer.player.pos,
              grid: lineupPlayer.player.grid,
              number: lineupPlayer.player.number,
            },
          }
        : player,
    );
  }

  private async addNewLineupPlayer(
    players: FixturePlayer[],
    lineupPlayer: FixturePlayerInfo,
    team: TeamInfo,
  ): Promise<FixturePlayer[]> {
    const player = await this.getPlayer(
      lineupPlayer.player.id,
      lineupPlayer.player.name,
    );

    if (player) {
      return this.addLineupPlayerToPlayersDate(
        players,
        player.id,
        lineupPlayer,
        team,
      );
    } else {
      const newPlayer = await this.mcPlayerRepo.createPlayer(
        lineupPlayer.player.id,
        lineupPlayer.player.name,
      );

      return this.addLineupPlayerToPlayersDate(
        players,
        newPlayer.id,
        lineupPlayer,
        team,
      );
    }
  }

  private async getPlayer(
    id: number | null,
    name: string | null,
  ): Promise<McPlayerDomainEntity | null> {
    let existingPlayer = null;

    if (typeof id === 'number') {
      existingPlayer = await this.mcPlayerRepo.getPlayerByApiId(id);
    }

    if (!existingPlayer && name) {
      existingPlayer = await this.mcPlayerRepo.getPlayerByName(name);
    }

    return existingPlayer;
  }

  private addLineupPlayerToPlayersDate(
    players: FixturePlayer[],
    playerId: ID,
    lineupPlayer: FixturePlayerInfo,
    team: TeamInfo,
  ): FixturePlayer[] {
    return [
      ...players,
      {
        team,
        player: {
          playerId,
          playerApiId: lineupPlayer.player.id,
          pos: lineupPlayer.player.pos,
          grid: lineupPlayer.player.grid,
          number: lineupPlayer.player.number,
          preMatchStatus: null,
        },
      },
    ];
  }

  private async handlePlayersStatistics(
    teamPlayersStatistics: FixturePlayersStatistic,
    players: FixturePlayer[],
    team: TeamInfo,
  ): Promise<FixturePlayer[]> {
    let updatedPlayers = [...players];

    for (const playerStatistic of teamPlayersStatistics.players) {
      const existingPlayer = updatedPlayers.find(
        (player) => player.player.playerApiId === playerStatistic.player.id,
      );

      if (existingPlayer) {
        updatedPlayers = this.updateExistingPlayerStatistics(
          updatedPlayers,
          existingPlayer,
          playerStatistic,
        );
      } else {
        updatedPlayers = await this.addNewPlayerWithStatistics(
          updatedPlayers,
          playerStatistic,
          team,
        );
      }
    }

    return updatedPlayers;
  }

  private updateExistingPlayerStatistics(
    players: FixturePlayer[],
    existingPlayer: FixturePlayer,
    playerStatistic: PlayersStatisticPlayer,
  ): FixturePlayer[] {
    return players.map((player) =>
      player.player.playerApiId === existingPlayer.player.playerApiId
        ? {
            ...player,
            player: {
              ...player.player,
              number: playerStatistic.statistics[0].games.number,
              rating: playerStatistic.statistics[0].games.rating,
              minutes: playerStatistic.statistics[0].games.minutes,
              goals: playerStatistic.statistics[0].goals.total ?? 0,
              assists: playerStatistic.statistics[0].goals.assists ?? 0,
              yellowCards: playerStatistic.statistics[0].cards.yellow,
              redCards: playerStatistic.statistics[0].cards.red,
              preMatchStatus: null,
            },
          }
        : player,
    );
  }

  private async addNewPlayerWithStatistics(
    players: FixturePlayer[],
    playerStatistic: PlayersStatisticPlayer,
    team: TeamInfo,
  ): Promise<FixturePlayer[]> {
    let player = await this.getPlayer(
      playerStatistic.player.id,
      playerStatistic.player.name,
    );

    if (!player) {
      player = await this.mcPlayerRepo.createPlayer(
        playerStatistic.player.id,
        playerStatistic.player.name,
      );
    }

    return this.addPlayerToLineupWithStatistics(
      players,
      player.id,
      playerStatistic,
      team,
    );
  }

  private addPlayerToLineupWithStatistics(
    players: FixturePlayer[],
    playerId: ID,
    playerStatistic: PlayersStatisticPlayer,
    team: TeamInfo,
  ): FixturePlayer[] {
    return [
      ...players,
      {
        team,
        player: {
          playerId,
          playerApiId: playerStatistic.player.id,
          pos: playerStatistic.statistics[0].games.position,
          grid: null,
          number: playerStatistic.statistics[0].games.number,
          rating: playerStatistic.statistics[0].games.rating,
          minutes: playerStatistic.statistics[0].games.minutes,
          goals: playerStatistic.statistics[0].goals.total ?? 0,
          assists: playerStatistic.statistics[0].goals.assists ?? 0,
          yellowCards: playerStatistic.statistics[0].cards.yellow,
          redCards: playerStatistic.statistics[0].cards.red,
          preMatchStatus: null,
        },
      },
    ];
  }

  private mapRawFixturesToDomainEntities(
    fixtures: McFixtureDomainEntity[],
    rawFixtures: GetFixtureResponse[],
    matchPlayers: Map<string, FixturePlayer[]>,
  ): Map<ID, McFixtureDomainEntity> {
    const domainEntities = new Map<ID, McFixtureDomainEntity>();
    fixtures.forEach((fixture) => {
      const rawFixture = rawFixtures.find(
        (rawFixture) => rawFixture.fixture.id === fixture.apiId,
      );

      if (rawFixture) {
        const oldProps = fixture.getPropsCopy();
        const newProps = this.createFixtureProps(
          fixture,
          rawFixture,
          matchPlayers,
          oldProps,
        );

        domainEntities.set(fixture.id, new McFixtureDomainEntity(newProps));
      }
    });

    return domainEntities;
  }

  private createFixtureProps(
    fixture: McFixtureDomainEntity,
    rawFixture: GetFixtureResponse,
    matchPlayers: Map<string, FixturePlayer[]>,
    oldProps: McFixtureDomainProps,
  ): McFixtureDomainProps {
    const { home, away } = this.getTeamsMatchStats(rawFixture);

    return {
      ...oldProps,
      date: new DateTimeVO(rawFixture.fixture.date),
      status: rawFixture.fixture.status.short,
      type: mapFixtureStatusToType(rawFixture.fixture.status.short),
      elapsed: rawFixture.fixture.status.elapsed,
      additionalTime: this.handleAdditionalTime(fixture, rawFixture),
      score: new ScoreVO(rawFixture.score),
      finishTime: this.handleFinishTime(rawFixture, fixture),
      events: this.mapEvents(rawFixture.events, matchPlayers, fixture),
      home: this.createTeamInfoVO(
        fixture.home.value,
        rawFixture,
        matchPlayers,
        fixture.id.value,
        home,
      ),
      away: this.createTeamInfoVO(
        fixture.away.value,
        rawFixture,
        matchPlayers,
        fixture.id.value,
        away,
      ),
    };
  }

  private getTeamsMatchStats(rawFixture: GetFixtureResponse): TeamsMatchStats {
    const home = {
      goals: rawFixture.goals.home,
      shotOutPenalties: rawFixture.score.penalty.home,
    };

    const away = {
      goals: rawFixture.goals.away,
      shotOutPenalties: rawFixture.score.penalty.away,
    };

    return { home, away };
  }

  private mapEvents(
    events: FixtureEvents[],
    matchPlayers: Map<string, FixturePlayer[]>,
    fixture: McFixtureDomainEntity,
  ): EventVO[] {
    return events.map((event) => {
      return new EventVO({
        time: event.time,
        teamId: this.mapEventTeam(event.team, fixture),
        playerId: this.mapEventPlayer(
          event.player,
          matchPlayers,
          fixture.id.value,
        ),
        assistPlayerId: this.mapEventPlayer(
          event.assist,
          matchPlayers,
          fixture.id.value,
        ),
        type: event.type,
        detail: event.detail as MC_EVENT_DETAIL,
        comments: event.comments,
      });
    });
  }

  private createTeamInfoVO(
    teamInfo: TeamInfo,
    rawFixture: GetFixtureResponse,
    matchPlayers: Map<string, FixturePlayer[]>,
    fixtureId: string,
    teamMatchStats: TeamMatchStats,
  ): TeamInfoVO {
    return new TeamInfoVO({
      teamId: teamInfo.teamId,
      teamApiId: teamInfo.teamApiId,
      form: teamInfo.form,
      playersInfo: this.mapPlayersInfo(
        teamInfo,
        matchPlayers.get(fixtureId) || [],
      ),
      formation: this.getFormation(rawFixture, teamInfo.teamApiId),
      statistics: this.handleStatistics(teamInfo, rawFixture),
      goals: teamMatchStats.goals,
      shotOutPenalties: teamMatchStats.shotOutPenalties,
    });
  }

  private handleAdditionalTime(
    fixture: McFixtureDomainEntity,
    rawFixture: GetFixtureResponse,
  ): AdditionalTimeVO {
    if (this.isFirstHalf(rawFixture)) {
      return new AdditionalTimeVO({
        first: rawFixture.fixture.status.extra ?? 0,
        second: 0,
      });
    } else if (this.isSecondHalf(rawFixture)) {
      return new AdditionalTimeVO({
        first: fixture.additionalTime.value.first,
        second: rawFixture.fixture.status.extra ?? 0,
      });
    } else {
      return fixture.additionalTime;
    }
  }

  private isFirstHalf(rawFixture: GetFixtureResponse): boolean {
    return (
      rawFixture.fixture.status.short === MC_FIXTURE_STATUS.ONE_H ||
      (rawFixture.fixture.status.elapsed === 45 &&
        rawFixture.fixture.status.short === MC_FIXTURE_STATUS.HT)
    );
  }

  private isSecondHalf(rawFixture: GetFixtureResponse): boolean {
    return rawFixture.fixture.status.short === MC_FIXTURE_STATUS.TWO_H;
  }

  private handleFinishTime(
    rawFixture: GetFixtureResponse,
    fixture: McFixtureDomainEntity,
  ): DateTimeVO | null {
    const type = mapFixtureStatusToType(rawFixture.fixture.status.short);

    if (fixture.finishTime?.value) {
      return fixture.finishTime;
    }

    if (
      type === MC_FIXTURE_TYPE.FINISHED ||
      type === MC_FIXTURE_TYPE.POSTPONED ||
      type === MC_FIXTURE_TYPE.CANCELLED ||
      type === MC_FIXTURE_TYPE.ABANDONED
    ) {
      return new DateTimeVO(new Date());
    }

    return null;
  }

  private mapEventTeam(team: Team, fixture: McFixtureDomainEntity): ID {
    if (team.id === fixture.home.value.teamApiId) {
      return fixture.home.value.teamId;
    } else if (team.id === fixture.away.value.teamApiId) {
      return fixture.away.value.teamId;
    } else {
      return null;
    }
  }

  private mapEventPlayer(
    rawPlayer: FixtureEventPlayer,
    matchPlayers: Map<string, FixturePlayer[]>,
    fixtureId: string,
  ): ID | null {
    const fixturePlayers = matchPlayers.get(fixtureId) || [];

    for (const player of fixturePlayers) {
      if (rawPlayer.id === null) {
        return null;
      }

      if (player.player.playerApiId === rawPlayer.id) {
        return player.player.playerId;
      }
    }

    return null;
  }

  private mapPlayersInfo(
    teamInfo: TeamInfo,
    matchPlayers: FixturePlayer[],
  ): PlayerInfo[] {
    const playersInfo = [] as PlayerInfo[];

    const teamPlayers = matchPlayers.filter(
      (player) => player.team.teamId.value === teamInfo.teamId.value,
    );

    for (const player of teamPlayers) {
      const existingPlayers = teamInfo.playersInfo.find(
        (existingPlayer) =>
          existingPlayer.playerApiId === player.player.playerApiId,
      );

      const playerInfo: PlayerInfo = {
        playerId: player.player.playerId,
        playerApiId: player.player.playerApiId,
        number: player.player.number,
        pos: player.player.pos,
        grid: player.player.grid,
        rating: player.player.rating,
        minutes: player.player.minutes,
        goals: player.player.goals,
        assists: player.player.assists,
        yellowCards: player.player.yellowCards,
        redCards: player.player.redCards,
        preMatchStatus: existingPlayers?.preMatchStatus
          ? existingPlayers.preMatchStatus
          : player.player.preMatchStatus,
      };

      playersInfo.push(playerInfo);
    }

    return playersInfo;
  }

  private getFormation(rawFixture: GetFixtureResponse, teamId: number): string {
    const team = rawFixture.lineups.find((lineup) => lineup.team.id === teamId);

    return team?.formation || '';
  }

  private handleStatistics(
    teamInfo: TeamInfo,
    rawFixture: GetFixtureResponse,
  ): Statistic[] {
    if (!rawFixture.statistics) {
      return [];
    }

    const teamStatistics = rawFixture.statistics.find(
      (statistic) => statistic.team.id === teamInfo.teamApiId,
    );

    if (!teamStatistics) {
      return [];
    }

    return teamStatistics.statistics;
  }
}
