import {
  Injectable,
  NotFoundException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Booking } from './bookings.schema';
import { BookingSeries } from './booking-series.schema';
import { Holiday } from '../holidays/holidays.schema';
import { CreateBookingDto } from './dto/create-booking.dto';
import { UpdateBookingDto } from './dto/update-booking.dto';
import {
  addWeeksKeepingLocalTime,
  formatMadridDateTime,
  madridDateKey,
  madridDayWindow,
  shiftKeepingWeekPattern,
} from './timezone';
import { OwedSessionsService } from '../owed-sessions/owed-sessions.service';

// Un solo nivel de populate no basta: dentro del workout hace falta el
// nombre/categoria de cada ejercicio para poder pintarlo (icono, etc.)
const WORKOUT_POPULATE = {
  path: 'workout',
  populate: { path: 'slots.exercise', select: 'name category' },
};

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// Cada vez que una serie necesita más rango generado (al crearla, o de
// pasada al listar si alguien mira más adelante de lo ya generado), se
// amplía hasta cubrir lo pedido más este colchón, para no tener que
// volver a ampliar en la próxima petición de la semana siguiente.
const SERIES_GENERATION_BUFFER_MS = 26 * WEEK_MS;

@Injectable()
export class BookingsService {
  constructor(
    @InjectModel(Booking.name) private bookingModel: Model<Booking>,
    @InjectModel(BookingSeries.name) private seriesModel: Model<BookingSeries>,
    @InjectModel(Holiday.name) private holidayModel: Model<Holiday>,
    private owedSessionsService: OwedSessionsService,
  ) {}

  async create(data: CreateBookingDto): Promise<Booking> {
    const { workoutId, recurrence, weightOverrides, ...rest } = data;
    const startTime = new Date(data.startTime);
    const endTime = new Date(data.endTime);
    const clients = data.clients ?? [];
    const weightOverridesPayload = weightOverrides?.map((o) => ({ exercise: o.exerciseId, sets: o.sets }));

    if (endTime <= startTime) {
      throw new ConflictException('La hora de fin debe ser posterior a la de inicio');
    }

    if (recurrence === 'weekly') {
      return this.createSeries(rest, clients, startTime, endTime, workoutId, weightOverridesPayload);
    }

    const created = new this.bookingModel({
      ...rest,
      clients,
      startTime,
      endTime,
      workout: workoutId || undefined,
      weightOverrides: weightOverridesPayload,
      // Igual que generateSeriesOccurrences: si ya es festivo al crearla,
      // nace rayada sin que haga falta entrar a marcarla a mano.
      holidaySkip: await this.isHoliday(startTime),
    });
    const saved = await created.save();
    if (rest.isDebtSettlement) {
      // Es para todo el grupo: se da por recuperada la más antigua de
      // CADA cliente de la sesión, no solo de uno. No se borra sola: se
      // deja constancia de qué sesión la recuperó (ver owed-sessions.service).
      const label = formatMadridDateTime(startTime);
      await Promise.all(
        clients.map((c) => this.owedSessionsService.markOldestAsRecovered(c, label)),
      );
    }
    return saved;
  }

  // Crea la plantilla de la serie y genera de golpe las primeras
  // semanas; el resto se va generando de pasada según haga falta (ver
  // ensureSeriesGenerated).
  private async createSeries(
    rest: Omit<CreateBookingDto, 'workoutId' | 'recurrence' | 'weightOverrides'>,
    clients: string[],
    startTime: Date,
    endTime: Date,
    workoutId?: string | null,
    weightOverridesPayload?: { exercise: string; sets: { reps?: number; weight?: number }[] }[],
  ): Promise<Booking> {
    const durationMinutes = Math.round((endTime.getTime() - startTime.getTime()) / 60000);

    const series = new this.seriesModel({
      trainer: rest.trainer,
      clients,
      durationMinutes,
      notes: rest.notes,
      workout: workoutId || undefined,
      weightOverrides: weightOverridesPayload,
      isPrivate: !!rest.isPrivate,
      isInterview: !!rest.isInterview,
      firstStartTime: startTime,
      // Se resta una semana para que el bucle de generación (que siempre
      // arranca en generatedUntil + 1 semana) empiece justo en firstStartTime.
      generatedUntil: addWeeksKeepingLocalTime(startTime, -1),
    });
    await series.save();

    await this.generateSeriesOccurrences(
      series,
      new Date(startTime.getTime() + SERIES_GENERATION_BUFFER_MS),
    );

    const firstBooking = await this.bookingModel.findOne({ series: series._id }).sort({ startTime: 1 });
    return firstBooking!;
  }

  private async generateSeriesOccurrences(series: BookingSeries, until: Date): Promise<void> {
    const durationMs = series.durationMinutes * 60000;
    const docs: Partial<Booking>[] = [];
    let cursor = addWeeksKeepingLocalTime(series.generatedUntil, 1);

    while (cursor.getTime() <= until.getTime() && (!series.endDate || cursor < series.endDate)) {
      docs.push({
        trainer: series.trainer,
        clients: series.clients,
        startTime: new Date(cursor),
        endTime: new Date(cursor.getTime() + durationMs),
        notes: series.notes,
        workout: series.workout,
        weightOverrides: series.weightOverrides,
        isPrivate: series.isPrivate,
        isInterview: series.isInterview,
        series: series._id as any,
        holidaySkip: await this.isHoliday(cursor),
      });
      cursor = addWeeksKeepingLocalTime(cursor, 1);
    }

    if (docs.length > 0) {
      await this.bookingModel.insertMany(docs);
    }
    series.generatedUntil = until;
    await series.save();
  }

  // Compara en hora de Madrid, no en UTC: una sesión de madrugada justo
  // tras la medianoche local cae, en UTC, en el día de calendario
  // anterior, y se quedaría sin encontrar su festivo.
  private async isHoliday(date: Date): Promise<boolean> {
    const count = await this.holidayModel.countDocuments({ date: madridDateKey(date) });
    return count > 0;
  }

  // Un festivo añadido (a mano o por la API) después de generar sesiones
  // futuras las deja sin marcar (holidaySkip se fija al crearlas, no se
  // revisa solo). Se corrige aquí, de pasada al listar, igual que
  // ensureSeriesGenerated: nunca toca el pasado, para no recalcular un
  // mes ya cerrado/cuadrado en Contabilidad, solo lo que todavía no ha
  // pasado dentro del rango pedido; tampoco toca una que el admin ya
  // haya decidido a mano (holidaySkipManual).
  private async ensureHolidaySkipUpToDate(from: string, to: string): Promise<void> {
    const rangeStart = new Date(Math.max(new Date(from).getTime(), Date.now()));
    const rangeEnd = new Date(to);
    if (rangeStart >= rangeEnd) return;

    // Un día de margen a cada lado: Holiday.date es una "clave" de día,
    // no un instante (ver madridDateKey/madridDayWindow), así que su
    // ventana real en Madrid puede caer justo al otro lado de rangeStart
    // o rangeEnd en UTC.
    const margin = 24 * 60 * 60 * 1000;
    const holidays = await this.holidayModel
      .find({ date: { $gte: new Date(rangeStart.getTime() - margin), $lt: new Date(rangeEnd.getTime() + margin) } })
      .select('date')
      .exec();
    if (holidays.length === 0) return;

    for (const h of holidays) {
      const { start: hDayStart, end: hDayEnd } = madridDayWindow(h.date);
      const lower = new Date(Math.max(hDayStart.getTime(), rangeStart.getTime()));
      const upper = new Date(Math.min(hDayEnd.getTime(), rangeEnd.getTime()));
      if (lower >= upper) continue;
      await this.bookingModel.updateMany(
        { startTime: { $gte: lower, $lt: upper }, holidaySkip: { $ne: true }, holidaySkipManual: { $ne: true } },
        { $set: { holidaySkip: true } },
      );
    }
  }

  // Se llama de pasada al listar (mismo estilo que resolveExpiredPunctualPlans
  // en purchases): si alguna serie que encaja en este filtro no llega
  // generada hasta el rango pedido, se amplía ahora mismo.
  private async ensureSeriesGenerated(
    seriesFilter: Record<string, unknown>,
    to: string,
  ): Promise<void> {
    const rangeEnd = new Date(to);
    const pending = await this.seriesModel.find({
      ...seriesFilter,
      generatedUntil: { $lt: rangeEnd },
      $or: [{ endDate: { $exists: false } }, { endDate: { $gt: rangeEnd } }],
    });
    for (const series of pending) {
      const horizon = new Date(
        Math.max(rangeEnd.getTime(), series.generatedUntil.getTime()) + SERIES_GENERATION_BUFFER_MS,
      );
      await this.generateSeriesOccurrences(series, horizon);
    }
  }

  async findByTrainerAndRange(
    trainerId: string,
    requestingUserId: string,
    from: string,
    to: string,
  ): Promise<Booking[]> {
    await this.ensureSeriesGenerated({ trainer: trainerId }, to);
    await this.ensureHolidaySkipUpToDate(from, to);
    const query: Record<string, unknown> = {
      trainer: trainerId,
      startTime: { $lt: new Date(to) },
      endTime: { $gt: new Date(from) },
    };
    // Las sesiones privadas de otro entrenador ni se listan.
    if (trainerId !== requestingUserId) {
      query.isPrivate = { $ne: true };
    }
    return this.bookingModel
      .find(query)
      // El telefono lo necesita el envio de recordatorios por WhatsApp.
      // Solo va en las vistas de entrenador/admin: en la de un cliente
      // expondria el numero de sus companeros de duo o trio.
      .populate('clients', 'firstName lastName phone')
      .populate(WORKOUT_POPULATE)
      .exec();
  }

  // Varios entrenadores a la vez (de 1 a N), para el filtro tipo checklist
  // del calendario. Sustituye a "un entrenador" y a "todos" con una única
  // consulta flexible.
  async findByTrainersAndRange(
    trainerIds: string[],
    requestingUserId: string,
    from: string,
    to: string,
  ): Promise<Booking[]> {
    if (trainerIds.length === 0) return [];
    await this.ensureSeriesGenerated({ trainer: { $in: trainerIds } }, to);
    await this.ensureHolidaySkipUpToDate(from, to);
    return this.bookingModel
      .find({
        trainer: { $in: trainerIds },
        startTime: { $lt: new Date(to) },
        endTime: { $gt: new Date(from) },
        $or: [{ isPrivate: { $ne: true } }, { trainer: requestingUserId }],
      })
      .populate('trainer', 'firstName lastName color')
      .populate('clients', 'firstName lastName phone')
      .populate(WORKOUT_POPULATE)
      .exec();
  }

  async findByClientAndRange(
    clientId: string,
    from: string,
    to: string,
  ): Promise<Booking[]> {
    await this.ensureSeriesGenerated({ clients: clientId }, to);
    await this.ensureHolidaySkipUpToDate(from, to);
    return this.bookingModel
      .find({
        clients: clientId,
        startTime: { $lt: new Date(to) },
        endTime: { $gt: new Date(from) },
      })
      .populate('trainer', 'firstName lastName color')
      .populate('clients', 'firstName lastName')
      .populate(WORKOUT_POPULATE)
      .exec();
  }

  // Igual que findByClientAndRange pero para muchos clientes de una vez:
  // una sola generacion de series y una sola consulta, en lugar de dos
  // por cliente. Sin populate a proposito, porque quien agrega estas
  // reservas (Contabilidad) solo mira fechas y estado. Un mismo Booking
  // sale una vez aunque lo compartan varios clientes (duo/trio): quien
  // llama lo reparte mirando su campo "clients".
  async findByClientsAndRange(
    clientIds: string[],
    from: string,
    to: string,
  ): Promise<Booking[]> {
    if (clientIds.length === 0) return [];
    await this.ensureSeriesGenerated({ clients: { $in: clientIds } }, to);
    await this.ensureHolidaySkipUpToDate(from, to);
    return this.bookingModel
      .find({
        clients: { $in: clientIds },
        startTime: { $lt: new Date(to) },
        endTime: { $gt: new Date(from) },
      })
      .select('clients startTime status holidaySkip isDebtSettlement')
      .exec();
  }

  // Se mantiene por compatibilidad con otras posibles llamadas existentes.
  async findAllInRange(
    requestingUserId: string,
    from: string,
    to: string,
  ): Promise<Booking[]> {
    await this.ensureSeriesGenerated({}, to);
    await this.ensureHolidaySkipUpToDate(from, to);
    return this.bookingModel
      .find({
        startTime: { $lt: new Date(to) },
        endTime: { $gt: new Date(from) },
        $or: [{ isPrivate: { $ne: true } }, { trainer: requestingUserId }],
      })
      .populate('trainer', 'firstName lastName color')
      .populate('clients', 'firstName lastName phone')
      .populate(WORKOUT_POPULATE)
      .exec();
  }

  async update(id: string, data: UpdateBookingDto, requestingUserId: string): Promise<Booking> {
    const existing = await this.bookingModel.findById(id);
    if (!existing) {
      throw new NotFoundException(`Booking with id ${id} not found`);
    }
    if (existing.isPrivate && existing.trainer.toString() !== requestingUserId) {
      throw new ForbiddenException('No puedes modificar una sesión privada de otro usuario');
    }

    const startTime = data.startTime ? new Date(data.startTime) : existing.startTime;
    const endTime = data.endTime ? new Date(data.endTime) : existing.endTime;

    if (endTime <= startTime) {
      throw new ConflictException('La hora de fin debe ser posterior a la de inicio');
    }

    // workoutId no forma parte del schema (el campo se llama "workout");
    // se traduce aparte. undefined = no tocar, null o id = reemplazar.
    const {
      workoutId,
      recurrence,
      applyWorkoutToSeries,
      applyTimeToSeries,
      weightOverrides,
      ...rest
    } = data;
    const updatePayload: Record<string, unknown> = { ...rest, startTime, endTime };
    if (workoutId !== undefined) {
      updatePayload.workout = workoutId;
    }

    // El arrastre en el calendario solo manda startTime/endTime (nunca
    // holidaySkip): si cambia de día hay que recalcularlo contra los
    // festivos actuales.
    if (data.startTime !== undefined && data.holidaySkip === undefined) {
      updatePayload.holidaySkip = await this.isHoliday(startTime);
      updatePayload.holidaySkipManual = false;
    } else if (data.holidaySkip !== undefined) {
      // El formulario de editar sí lo manda siempre, pero solo es una
      // decisión a mano de verdad cuando contradice el festivo real: si
      // coincide con el cálculo automático no hay nada que proteger, y
      // así el auto-heal sigue pudiendo corregirla si hiciera falta.
      updatePayload.holidaySkipManual = data.holidaySkip !== (await this.isHoliday(startTime));
    }

    // exerciseId (DTO) -> exercise (schema). undefined = no tocar.
    let weightOverridesPayload: { exercise: string; sets: { reps?: number; weight?: number }[] }[] | undefined;
    if (weightOverrides !== undefined) {
      weightOverridesPayload = weightOverrides.map((o) => ({ exercise: o.exerciseId, sets: o.sets }));
      updatePayload.weightOverrides = weightOverridesPayload;
    } else if (workoutId !== undefined && workoutId !== (existing.workout?.toString() ?? null)) {
      // Se asigna una plantilla distinta sin mandar pesos nuevos: los
      // overrides que hubiera apuntarían a ejercicios de la plantilla
      // vieja, así que se limpian.
      updatePayload.weightOverrides = [];
    }

    // Convertir una sesión puntual en semanal: solo tiene sentido si
    // todavía no pertenece a ninguna serie (si ya es de una, ya es
    // semanal; no hay "al revés" desde aquí). Esta misma sesión pasa a
    // ser la primera ocurrencia, con la fecha/hora ya actualizada más
    // arriba; el resto de semanas se generan a partir de la siguiente.
    if (recurrence === 'weekly' && !existing.series) {
      const durationMinutes = Math.round((endTime.getTime() - startTime.getTime()) / 60000);
      const series = new this.seriesModel({
        trainer: updatePayload.trainer ?? existing.trainer,
        clients: updatePayload.clients ?? existing.clients,
        durationMinutes,
        notes: updatePayload.notes ?? existing.notes,
        workout: updatePayload.workout !== undefined ? updatePayload.workout : existing.workout,
        isPrivate: updatePayload.isPrivate ?? existing.isPrivate,
        isInterview: updatePayload.isInterview ?? existing.isInterview,
        firstStartTime: startTime,
        generatedUntil: startTime,
      });
      await series.save();
      updatePayload.series = series._id;
      await this.generateSeriesOccurrences(
        series,
        new Date(startTime.getTime() + SERIES_GENERATION_BUFFER_MS),
      );
    }

    // Solo se da por recuperada una clase debida la primera vez que se
    // marca esta sesión como "debida": si ya lo estaba (se está editando
    // otra cosa de la misma sesión), no se vuelve a marcar otra. Es para
    // todo el grupo: se recupera la más antigua de CADA cliente, dejando
    // constancia de qué sesión la recuperó (no se borra sola).
    if (data.isDebtSettlement && !existing.isDebtSettlement) {
      const settlingClients = ((updatePayload.clients as string[] | undefined) ?? existing.clients).map(
        (c: any) => c.toString(),
      );
      const label = formatMadridDateTime(startTime);
      await Promise.all(
        settlingClients.map((c) => this.owedSessionsService.markOldestAsRecovered(c, label)),
      );
    }

    const updated = await this.bookingModel
      .findByIdAndUpdate(id, updatePayload, { new: true })
      .populate('trainer', 'firstName lastName color')
      .populate('clients', 'firstName lastName phone')
      .populate(WORKOUT_POPULATE)
      .exec();

    // "Esta y todas las futuras": además de esta sesión (ya actualizada
    // arriba), se aplica el mismo entrenamiento (o su borrado) a las
    // demás sesiones ya generadas de la serie a partir de esta fecha, y
    // se deja en la plantilla de la serie para que las que se generen
    // más adelante también lo lleven.
    if (applyWorkoutToSeries && existing.series && workoutId !== undefined) {
      // Si esta misma llamada también trae pesos nuevos, esos son los que
      // se propagan (ver bloque de abajo); si no, al cambiar de plantilla
      // para toda la serie los overrides viejos tampoco valen ya.
      const workoutUpdate: Record<string, unknown> = { workout: workoutId };
      if (weightOverridesPayload === undefined) workoutUpdate.weightOverrides = [];
      await this.bookingModel.updateMany(
        { series: existing.series, startTime: { $gte: startTime }, _id: { $ne: id } },
        workoutUpdate,
      );
      await this.seriesModel.findByIdAndUpdate(existing.series, workoutUpdate);
    }

    // Pesos: a diferencia del entrenamiento, se propagan siempre hacia
    // adelante sin preguntar (es rutinario, cada sesión), y nunca a las
    // sesiones pasadas (startTime < la de esta sesión se queda fuera).
    if (weightOverridesPayload !== undefined && existing.series) {
      await this.bookingModel.updateMany(
        { series: existing.series, startTime: { $gte: startTime }, _id: { $ne: id } },
        { weightOverrides: weightOverridesPayload },
      );
      await this.seriesModel.findByIdAndUpdate(existing.series, { weightOverrides: weightOverridesPayload });
    }

    // "Esta y todas las futuras", pero para el día/hora: las sesiones que
    // ya estaban generadas se desplazan al mismo día de la semana y hora
    // a la que se acaba de mover esta (no las pasadas), y la serie se
    // reancla a ese patrón para las que falten por generar.
    if (applyTimeToSeries && existing.series && data.startTime) {
      const series = await this.seriesModel.findById(existing.series);
      if (series) {
        const futureBookings = await this.bookingModel.find({
          series: existing.series,
          startTime: { $gte: existing.startTime },
          _id: { $ne: id },
        });
        if (futureBookings.length > 0) {
          // Cambian de día: el festivo en el que caían antes ya no pinta
          // nada, hay que recalcularlo contra el día nuevo de cada una.
          // Salvo que el admin ya la hubiera decidido a mano (holidaySkipManual):
          // esa no se toca.
          const ops = await Promise.all(
            futureBookings.map(async (b) => {
              const newStart = shiftKeepingWeekPattern(b.startTime, existing.startTime, startTime);
              const newEnd = new Date(newStart.getTime() + (b.endTime.getTime() - b.startTime.getTime()));
              const update: Record<string, unknown> = { startTime: newStart, endTime: newEnd };
              if (!b.holidaySkipManual) {
                update.holidaySkip = await this.isHoliday(newStart);
              }
              return { updateOne: { filter: { _id: b._id }, update } };
            }),
          );
          await this.bookingModel.bulkWrite(ops);
        }
        series.generatedUntil = shiftKeepingWeekPattern(series.generatedUntil, existing.startTime, startTime);
        await series.save();
      }
    }

    return updated!;
  }

  async remove(id: string, requestingUserId: string): Promise<void> {
    const existing = await this.bookingModel.findById(id);
    if (!existing) {
      throw new NotFoundException(`Booking with id ${id} not found`);
    }
    if (existing.isPrivate && existing.trainer.toString() !== requestingUserId) {
      throw new ForbiddenException('No puedes borrar una sesión privada de otro usuario');
    }
    await this.bookingModel.findByIdAndDelete(id);
  }

  // Borra esta sesión y todas las futuras (misma fecha en adelante) de su
  // serie, y para la serie para que no genere más a partir de aquí. El
  // pasado ya generado no se toca. Si la sesión no es de ninguna serie,
  // se comporta como un borrado normal.
  async removeSeriesFrom(id: string, requestingUserId: string): Promise<void> {
    const existing = await this.bookingModel.findById(id);
    if (!existing) {
      throw new NotFoundException(`Booking with id ${id} not found`);
    }
    if (existing.isPrivate && existing.trainer.toString() !== requestingUserId) {
      throw new ForbiddenException('No puedes borrar una sesión privada de otro usuario');
    }

    if (!existing.series) {
      await this.bookingModel.findByIdAndDelete(id);
      return;
    }

    await this.bookingModel.deleteMany({
      series: existing.series,
      startTime: { $gte: existing.startTime },
    });
    await this.seriesModel.findByIdAndUpdate(existing.series, { endDate: existing.startTime });
  }
}
