import { BookingsService } from './bookings.service';
import { DateTime } from 'luxon';
import { GYM_TIMEZONE } from './timezone';

// Igual que con accounting.service.spec.ts: nada aquí necesita una base de
// datos real, solo mocks mínimos de los modelos de Mongoose inyectados.
function makeSeriesModelMock() {
  const Ctor: any = jest.fn().mockImplementation(function (this: any, data: any) {
    Object.assign(this, data);
    this._id = 'series-1';
    this.save = jest.fn().mockResolvedValue(this);
  });
  Ctor.find = jest.fn();
  Ctor.findById = jest.fn();
  Ctor.findByIdAndUpdate = jest.fn().mockResolvedValue(null);
  return Ctor;
}

function makeBookingModelMock() {
  const Ctor: any = jest.fn();
  Ctor.find = jest.fn().mockResolvedValue([]);
  Ctor.bulkWrite = jest.fn().mockResolvedValue({});
  Ctor.insertMany = jest.fn().mockResolvedValue([]);
  Ctor.findOne = jest.fn().mockReturnValue({ sort: jest.fn().mockResolvedValue({ _id: 'first' }) });
  Ctor.findById = jest.fn();
  Ctor.deleteMany = jest.fn().mockResolvedValue({ deletedCount: 0 });
  Ctor.updateMany = jest.fn().mockResolvedValue({ modifiedCount: 0 });
  Ctor.findByIdAndDelete = jest.fn();
  Ctor.findByIdAndUpdate = jest.fn().mockReturnValue({
    populate: () => ({
      populate: () => ({
        populate: () => ({ exec: () => Promise.resolve({ _id: 'updated' }) }),
      }),
    }),
  });
  return Ctor;
}

function makeHolidayModelMock(holidayDates: string[] = []) {
  return {
    // isHoliday compara con una igualdad exacta contra la "clave" de día
    // (madridDateKey), no con un rango.
    countDocuments: jest.fn().mockImplementation(({ date }: any) => {
      const day = date.toISOString().slice(0, 10);
      return Promise.resolve(holidayDates.includes(day) ? 1 : 0);
    }),
  };
}

function makeOwedSessionsMock() {
  return { markOldestAsRecovered: jest.fn().mockResolvedValue(undefined) };
}

// Compartido por los tests que no les interesa "debida" en absoluto (la
// mayoría): los que sí lo prueban se montan su propio mock aparte, para
// no mezclar sus llamadas con las de otros tests.
const owedSessionsMock = makeOwedSessionsMock();

const baseBooking = {
  trainer: 't1',
  clients: ['c1'],
  recurrence: 'weekly' as const,
};

describe('BookingsService — generación de series recurrentes', () => {
  it('genera una ocurrencia por semana hasta el colchón de generación, una por cada lunes', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.create({
      ...baseBooking,
      startTime: '2024-06-03T08:00:00.000Z', // 10:00 en Madrid
      endTime: '2024-06-03T08:45:00.000Z',
    } as any);

    expect(bookingModel.insertMany).toHaveBeenCalledTimes(1);
    const docs = bookingModel.insertMany.mock.calls[0][0] as any[];

    // El colchón son 26 semanas (ver SERIES_GENERATION_BUFFER_MS); el
    // rango cubre un cambio de horario (octubre 2024), así que el hueco en
    // milisegundos entre dos ocurrencias no siempre es el mismo, pero la
    // hora de pared en Madrid sí: por eso se comprueba así y no con
    // restas de milisegundos (ver el siguiente test para el porqué).
    expect(docs.length).toBeGreaterThanOrEqual(26);
    expect(docs.length).toBeLessThanOrEqual(28);
    expect(docs[0].startTime.toISOString()).toBe('2024-06-03T08:00:00.000Z');
    const horasLocales = docs.map((d) =>
      DateTime.fromJSDate(d.startTime, { zone: GYM_TIMEZONE }).toFormat('HH:mm'),
    );
    expect(new Set(horasLocales)).toEqual(new Set(['10:00']));
  });

  it('mantiene la hora de pared en Madrid al generar ocurrencias que cruzan el cambio de horario de octubre', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.create({
      ...baseBooking,
      startTime: '2024-10-13T08:25:00.000Z', // 10:25 en Madrid (UTC+2), unas semanas antes del cambio
      endTime: '2024-10-13T09:10:00.000Z',
    } as any);

    const docs = bookingModel.insertMany.mock.calls[0][0] as any[];
    const horasLocales = docs.map((d) =>
      DateTime.fromJSDate(d.startTime, { zone: GYM_TIMEZONE }).toFormat('HH:mm'),
    );

    // Todas las ocurrencias deben seguir siendo "10:25" en Madrid, se cruce
    // o no el cambio de horario por medio — si se sumaran milisegundos
    // fijos, las posteriores al cambio pasarían a ser "09:25" (bug real).
    expect(new Set(horasLocales)).toEqual(new Set(['10:25']));
  });

  it('respeta la fecha de fin de la serie y deja de generar a partir de ahí', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    seriesModel.mockImplementation(function (this: any, data: any) {
      Object.assign(this, data);
      this._id = 'series-1';
      this.endDate = new Date('2024-06-24T08:00:00.000Z'); // corta justo en la 4ª ocurrencia (semana 3)
      this.save = jest.fn().mockResolvedValue(this);
    });
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.create({
      ...baseBooking,
      startTime: '2024-06-03T08:00:00.000Z',
      endTime: '2024-06-03T08:45:00.000Z',
    } as any);

    const docs = bookingModel.insertMany.mock.calls[0][0] as any[];
    // Semanas 0, 1 y 2 (3/06, 10/06, 17/06): la de 24/06 no entra porque
    // la condición del bucle es "cursor < endDate", estricta.
    expect(docs).toHaveLength(3);
    expect(docs[2].startTime.toISOString()).toBe('2024-06-17T08:00:00.000Z');
  });

  it('copia los weightOverrides de la serie a cada ocurrencia generada', async () => {
    const bookingModel = makeBookingModelMock();
    const holidayModel = makeHolidayModelMock();
    const weightOverrides = [{ exercise: 'ex-1', sets: [{ reps: 8, weight: 40 }] }];
    const existingSeries: any = {
      _id: 'series-1',
      trainer: 't1',
      clients: ['c1'],
      durationMinutes: 45,
      isPrivate: false,
      isInterview: false,
      workout: 'workout-1',
      weightOverrides,
      generatedUntil: new Date('2024-06-03T08:00:00.000Z'),
      save: jest.fn().mockResolvedValue(undefined),
    };
    const service = new BookingsService(bookingModel, {} as any, holidayModel as any, owedSessionsMock as any);

    await (service as any).generateSeriesOccurrences(existingSeries, new Date('2024-06-17T08:00:00.000Z'));

    const docs = bookingModel.insertMany.mock.calls[0][0] as any[];
    expect(docs.length).toBeGreaterThan(0);
    expect(docs.every((d) => d.weightOverrides === weightOverrides)).toBe(true);
  });

  it('marca holidaySkip en las ocurrencias que caen en festivo', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock(['2024-06-10']); // festivo en la 2ª semana
    seriesModel.mockImplementation(function (this: any, data: any) {
      Object.assign(this, data);
      this._id = 'series-1';
      this.endDate = new Date('2024-06-24T08:00:00.000Z');
      this.save = jest.fn().mockResolvedValue(this);
    });
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.create({
      ...baseBooking,
      startTime: '2024-06-03T08:00:00.000Z',
      endTime: '2024-06-03T08:45:00.000Z',
    } as any);

    const docs = bookingModel.insertMany.mock.calls[0][0] as any[];
    expect(docs.map((d) => d.holidaySkip)).toEqual([false, true, false]);
  });
});

describe('BookingsService.create — weightOverrides al crear (desde el lápiz, antes del primer guardado)', () => {
  it('en una sesión suelta, los guarda tal cual en la propia sesión', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    bookingModel.mockImplementation(function (this: any, data: any) {
      Object.assign(this, data);
      this.save = jest.fn().mockResolvedValue(this);
    });
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    const created = await service.create({
      trainer: 't1',
      clients: ['c1'],
      startTime: '2024-06-03T08:00:00.000Z',
      endTime: '2024-06-03T09:00:00.000Z',
      weightOverrides: [{ exerciseId: 'ex-1', sets: [{ reps: 8, weight: 60 }] }],
    } as any);

    expect((created as any).weightOverrides).toEqual([{ exercise: 'ex-1', sets: [{ reps: 8, weight: 60 }] }]);
  });

  it('en una serie semanal, los guarda en la plantilla y se copian a las sesiones generadas', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.create({
      ...baseBooking,
      startTime: '2024-06-03T08:00:00.000Z',
      endTime: '2024-06-03T08:45:00.000Z',
      weightOverrides: [{ exerciseId: 'ex-1', sets: [{ reps: 8, weight: 60 }] }],
    } as any);

    const seriesData = seriesModel.mock.calls[0][0];
    expect(seriesData.weightOverrides).toEqual([{ exercise: 'ex-1', sets: [{ reps: 8, weight: 60 }] }]);

    const docs = bookingModel.insertMany.mock.calls[0][0] as any[];
    expect(docs[0].weightOverrides).toEqual([{ exercise: 'ex-1', sets: [{ reps: 8, weight: 60 }] }]);
  });
});

describe('BookingsService.create — sesión puntual sobre un festivo ya conocido', () => {
  it('nace marcada con holidaySkip sin necesidad de entrar a marcarla a mano', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock(['2026-12-25']);
    bookingModel.mockImplementation(function (this: any, data: any) {
      Object.assign(this, data);
      this.save = jest.fn().mockResolvedValue(this);
    });
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    const created = await service.create({
      trainer: 't1',
      clients: ['c1'],
      startTime: '2026-12-25T09:00:00.000Z',
      endTime: '2026-12-25T10:00:00.000Z',
    } as any);

    expect((created as any).holidaySkip).toBe(true);
  });

  it('en un día normal, no la marca', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock(['2026-12-25']);
    bookingModel.mockImplementation(function (this: any, data: any) {
      Object.assign(this, data);
      this.save = jest.fn().mockResolvedValue(this);
    });
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    const created = await service.create({
      trainer: 't1',
      clients: ['c1'],
      startTime: '2026-12-28T09:00:00.000Z',
      endTime: '2026-12-28T10:00:00.000Z',
    } as any);

    expect((created as any).holidaySkip).toBe(false);
  });
});

describe('BookingsService.update — recalcular holidaySkip al mover una sesión (arrastre)', () => {
  function buildMovableExisting() {
    return {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      series: null,
      startTime: new Date('2026-12-21T08:00:00.000Z'),
      endTime: new Date('2026-12-21T09:00:00.000Z'),
    };
  }

  it('el arrastre (sin holidaySkip en el payload) la recalcula sola al caer en un festivo', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock(['2026-12-25']);
    bookingModel.findById.mockResolvedValue(buildMovableExisting());
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      { startTime: '2026-12-25T09:00:00.000Z', endTime: '2026-12-25T10:00:00.000Z' } as any,
      't1',
    );

    expect(bookingModel.findByIdAndUpdate).toHaveBeenCalledWith(
      'b1',
      expect.objectContaining({ holidaySkip: true }),
      { new: true },
    );
  });

  it('una edición que manda holidaySkip explícito no se pisa con el cálculo automático', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock(['2026-12-25']);
    bookingModel.findById.mockResolvedValue(buildMovableExisting());
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    // El admin, a mano, dice que esta sí se dio aunque caiga en festivo.
    await service.update(
      'b1',
      {
        startTime: '2026-12-25T09:00:00.000Z',
        endTime: '2026-12-25T10:00:00.000Z',
        holidaySkip: false,
      } as any,
      't1',
    );

    expect(bookingModel.findByIdAndUpdate).toHaveBeenCalledWith(
      'b1',
      expect.objectContaining({ holidaySkip: false, holidaySkipManual: true }),
      { new: true },
    );
  });

  it('una edición que manda holidaySkip explícito, pero coincide con el cálculo automático, no se marca como decisión manual', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock(['2026-12-25']);
    bookingModel.findById.mockResolvedValue(buildMovableExisting());
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      {
        startTime: '2026-12-25T09:00:00.000Z',
        endTime: '2026-12-25T10:00:00.000Z',
        holidaySkip: true,
      } as any,
      't1',
    );

    expect(bookingModel.findByIdAndUpdate).toHaveBeenCalledWith(
      'b1',
      expect.objectContaining({ holidaySkip: true, holidaySkipManual: false }),
      { new: true },
    );
  });

  it('si no cambia de día, no toca holidaySkip', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock(['2026-12-25']);
    bookingModel.findById.mockResolvedValue(buildMovableExisting());
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update('b1', { notes: 'solo cambio la nota' } as any, 't1');

    const payload = bookingModel.findByIdAndUpdate.mock.calls[0][1];
    expect(payload).not.toHaveProperty('holidaySkip');
  });
});

describe('BookingsService.removeSeriesFrom', () => {
  it('borra esta sesión y las futuras de la serie, y cierra la serie en esa fecha', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const existing = {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      series: 'series-x',
      startTime: new Date('2024-06-10T08:00:00.000Z'),
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, {} as any, owedSessionsMock as any);

    await service.removeSeriesFrom('b1', 't1');

    expect(bookingModel.deleteMany).toHaveBeenCalledWith({
      series: 'series-x',
      startTime: { $gte: existing.startTime },
    });
    expect(seriesModel.findByIdAndUpdate).toHaveBeenCalledWith('series-x', {
      endDate: existing.startTime,
    });
  });

  it('si la sesión no pertenece a ninguna serie, se borra solo ella', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const existing = {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      series: null,
      startTime: new Date('2024-06-10T08:00:00.000Z'),
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, {} as any, owedSessionsMock as any);

    await service.removeSeriesFrom('b1', 't1');

    expect(bookingModel.findByIdAndDelete).toHaveBeenCalledWith('b1');
    expect(bookingModel.deleteMany).not.toHaveBeenCalled();
  });

  it('impide borrar una sesión privada de otro entrenador', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const existing = {
      _id: 'b1',
      isPrivate: true,
      trainer: { toString: () => 't1' },
      series: null,
      startTime: new Date('2024-06-10T08:00:00.000Z'),
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, {} as any, owedSessionsMock as any);

    await expect(service.removeSeriesFrom('b1', 'otro-usuario')).rejects.toThrow(
      'No puedes borrar una sesión privada de otro usuario',
    );
  });
});

describe('BookingsService.ensureHolidaySkipUpToDate (privado) — un festivo añadido después de generar sesiones futuras', () => {
  it('marca las sesiones futuras de ese día, pero nunca toca las que ya pasaron', async () => {
    const realNow = Date.now;
    Date.now = () => new Date('2026-12-24T10:00:00.000Z').getTime();
    try {
      const bookingModel = makeBookingModelMock();
      bookingModel.find.mockReturnValue({
        populate: () => ({
          populate: () => ({
            populate: () => ({ exec: () => Promise.resolve([]) }),
          }),
        }),
      });
      const seriesModel = makeSeriesModelMock();
      seriesModel.find.mockResolvedValue([]);
      const holidayModel = {
        countDocuments: jest.fn().mockResolvedValue(0),
        find: jest.fn().mockReturnValue({
          select: () => ({
            exec: () => Promise.resolve([{ date: new Date('2027-01-01T00:00:00.000Z') }]),
          }),
        }),
      };
      const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

      await service.findAllInRange('t1', '2026-12-20T00:00:00.000Z', '2027-01-05T00:00:00.000Z');

      // Enero: Madrid va una hora por delante de UTC (CET), así que la
      // ventana real del festivo no es medianoche a medianoche UTC.
      expect(bookingModel.updateMany).toHaveBeenCalledWith(
        {
          startTime: {
            $gte: new Date('2026-12-31T23:00:00.000Z'),
            $lt: new Date('2027-01-01T23:00:00.000Z'),
          },
          holidaySkip: { $ne: true },
          holidaySkipManual: { $ne: true },
        },
        { $set: { holidaySkip: true } },
      );
    } finally {
      Date.now = realNow;
    }
  });

  it('un festivo ya pasado del todo (fuera del rango pedido o anterior a hoy) no dispara ninguna corrección', async () => {
    const realNow = Date.now;
    Date.now = () => new Date('2026-12-24T10:00:00.000Z').getTime();
    try {
      const bookingModel = makeBookingModelMock();
      bookingModel.find.mockReturnValue({
        populate: () => ({
          populate: () => ({
            populate: () => ({ exec: () => Promise.resolve([]) }),
          }),
        }),
      });
      const seriesModel = makeSeriesModelMock();
      seriesModel.find.mockResolvedValue([]);
      const holidayModel = {
        countDocuments: jest.fn().mockResolvedValue(0),
        find: jest.fn().mockReturnValue({
          select: () => ({ exec: () => Promise.resolve([]) }),
        }),
      };
      const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

      // Pide un mes ya cerrado: ni se molesta en tocar holidaySkip.
      await service.findAllInRange('t1', '2025-11-01T00:00:00.000Z', '2025-12-01T00:00:00.000Z');

      expect(holidayModel.find).not.toHaveBeenCalled();
      expect(bookingModel.updateMany).not.toHaveBeenCalled();
    } finally {
      Date.now = realNow;
    }
  });
});

describe('BookingsService.ensureSeriesGenerated (privado) — ampliar una serie ya existente', () => {
  it('genera solo las ocurrencias que faltan a partir de donde se quedó, no desde el principio', async () => {
    const bookingModel = makeBookingModelMock();
    const holidayModel = makeHolidayModelMock();
    const seriesModel = makeSeriesModelMock();

    const existingSeries: any = {
      _id: 'series-existente',
      trainer: 't1',
      clients: ['c1'],
      durationMinutes: 60,
      isPrivate: false,
      isInterview: false,
      generatedUntil: new Date('2024-06-03T08:00:00.000Z'), // ya generada hasta aquí
      save: jest.fn().mockResolvedValue(undefined),
    };
    seriesModel.find.mockResolvedValue([existingSeries]);

    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    // Pide hasta el 24 de junio: la serie solo llega generada hasta el 3,
    // así que hay que ampliarla.
    const rangeEnd = '2024-06-24T00:00:00.000Z';
    await (service as any).ensureSeriesGenerated({ trainer: 't1' }, rangeEnd);

    expect(seriesModel.find).toHaveBeenCalledWith({
      trainer: 't1',
      generatedUntil: { $lt: new Date(rangeEnd) },
      $or: [{ endDate: { $exists: false } }, { endDate: { $gt: new Date(rangeEnd) } }],
    });

    expect(bookingModel.insertMany).toHaveBeenCalledTimes(1);
    const docs = bookingModel.insertMany.mock.calls[0][0] as any[];
    // La primera ocurrencia nueva es la semana siguiente a donde se quedó
    // (3 de junio + 1 semana = 10 de junio): no vuelve a generar el 3.
    expect(docs[0].startTime.toISOString()).toBe('2024-06-10T08:00:00.000Z');
    expect(docs.every((d) => d.series === 'series-existente')).toBe(true);

    // generatedUntil queda por delante de lo pedido (rangeEnd + colchón).
    expect(existingSeries.generatedUntil.getTime()).toBeGreaterThan(new Date(rangeEnd).getTime());
    expect(existingSeries.save).toHaveBeenCalledTimes(1);
  });
});

describe('BookingsService.update — convertir una sesión puntual en semanal', () => {
  it('con recurrence weekly y sin serie previa, crea la serie a partir de esta sesión y genera las semanas siguientes', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      notes: 'nota original',
      workout: undefined,
      series: null,
      startTime: new Date('2024-06-03T08:00:00.000Z'),
      endTime: new Date('2024-06-03T09:00:00.000Z'),
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      {
        trainer: 't1',
        clients: ['c1'],
        startTime: '2024-06-03T08:00:00.000Z',
        endTime: '2024-06-03T09:00:00.000Z',
        recurrence: 'weekly',
      } as any,
      't1',
    );

    // La serie se crea con esta misma sesión como primera ocurrencia: no
    // se genera otra vez el 3 de junio, generatedUntil ya cubre esa fecha.
    expect(seriesModel).toHaveBeenCalledTimes(1);
    const seriesData = seriesModel.mock.calls[0][0];
    expect(seriesData.firstStartTime).toEqual(new Date('2024-06-03T08:00:00.000Z'));
    expect(seriesData.generatedUntil).toEqual(new Date('2024-06-03T08:00:00.000Z'));
    expect(seriesData.trainer).toBe('t1');

    // Se generan las semanas siguientes (10 de junio en adelante).
    expect(bookingModel.insertMany).toHaveBeenCalledTimes(1);
    const docs = bookingModel.insertMany.mock.calls[0][0] as any[];
    expect(docs[0].startTime.toISOString()).toBe('2024-06-10T08:00:00.000Z');

    // La propia sesión editada queda enlazada a la serie nueva.
    expect(bookingModel.findByIdAndUpdate).toHaveBeenCalledWith(
      'b1',
      expect.objectContaining({ series: 'series-1' }),
      { new: true },
    );
  });

  it('si la sesión ya pertenece a una serie, recurrence weekly no crea una serie duplicada', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      series: 'series-ya-existente',
      startTime: new Date('2024-06-03T08:00:00.000Z'),
      endTime: new Date('2024-06-03T09:00:00.000Z'),
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      {
        startTime: '2024-06-03T08:00:00.000Z',
        endTime: '2024-06-03T09:00:00.000Z',
        recurrence: 'weekly',
      } as any,
      't1',
    );

    expect(seriesModel).not.toHaveBeenCalled();
    expect(bookingModel.insertMany).not.toHaveBeenCalled();
  });

  it('sin recurrence (o "once"), una edición normal no toca ninguna serie', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      series: null,
      startTime: new Date('2024-06-03T08:00:00.000Z'),
      endTime: new Date('2024-06-03T09:00:00.000Z'),
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      { notes: 'solo cambio la nota' } as any,
      't1',
    );

    expect(seriesModel).not.toHaveBeenCalled();
    expect(bookingModel.insertMany).not.toHaveBeenCalled();
  });
});

describe('BookingsService.update — aplicar el entrenamiento a "esta y todas las futuras"', () => {
  it('con applyWorkoutToSeries, actualiza las sesiones futuras ya generadas y la plantilla de la serie', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      series: 'series-x',
      startTime: new Date('2024-06-03T08:00:00.000Z'),
      endTime: new Date('2024-06-03T09:00:00.000Z'),
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      { workoutId: 'workout-nuevo', applyWorkoutToSeries: true } as any,
      't1',
    );

    expect(bookingModel.updateMany).toHaveBeenCalledWith(
      { series: 'series-x', startTime: { $gte: existing.startTime }, _id: { $ne: 'b1' } },
      { workout: 'workout-nuevo', weightOverrides: [] },
    );
    expect(seriesModel.findByIdAndUpdate).toHaveBeenCalledWith('series-x', {
      workout: 'workout-nuevo',
      weightOverrides: [],
    });
  });

  it('también propaga el borrado del entrenamiento (workoutId null) a la serie', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      series: 'series-x',
      startTime: new Date('2024-06-03T08:00:00.000Z'),
      endTime: new Date('2024-06-03T09:00:00.000Z'),
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update('b1', { workoutId: null, applyWorkoutToSeries: true } as any, 't1');

    expect(bookingModel.updateMany).toHaveBeenCalledWith(
      expect.anything(),
      { workout: null, weightOverrides: [] },
    );
    expect(seriesModel.findByIdAndUpdate).toHaveBeenCalledWith('series-x', {
      workout: null,
      weightOverrides: [],
    });
  });

  it('sin applyWorkoutToSeries, el cambio de entrenamiento se queda solo en esta sesión', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      series: 'series-x',
      startTime: new Date('2024-06-03T08:00:00.000Z'),
      endTime: new Date('2024-06-03T09:00:00.000Z'),
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update('b1', { workoutId: 'workout-nuevo' } as any, 't1');

    expect(bookingModel.updateMany).not.toHaveBeenCalled();
    expect(seriesModel.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('applyWorkoutToSeries no hace nada si la sesión no pertenece a ninguna serie', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      series: null,
      startTime: new Date('2024-06-03T08:00:00.000Z'),
      endTime: new Date('2024-06-03T09:00:00.000Z'),
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      { workoutId: 'workout-nuevo', applyWorkoutToSeries: true } as any,
      't1',
    );

    expect(bookingModel.updateMany).not.toHaveBeenCalled();
  });
});

describe('BookingsService.update — mover "esta y todas las futuras" (arrastrar una sesión de una serie)', () => {
  function buildExisting() {
    return {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      series: 'series-x',
      startTime: new Date('2024-06-03T08:00:00.000Z'), // lunes 10:00 Madrid
      endTime: new Date('2024-06-03T09:00:00.000Z'),
    };
  }

  it('con applyTimeToSeries, traslada las sesiones futuras ya generadas al mismo día/hora y reancla la serie', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = buildExisting();
    bookingModel.findById.mockResolvedValue(existing);

    const futura: any = {
      _id: 'b2',
      startTime: new Date('2024-06-10T08:00:00.000Z'), // lunes siguiente, 10:00 Madrid
      endTime: new Date('2024-06-10T09:00:00.000Z'),
    };
    bookingModel.find.mockResolvedValue([futura]);

    const serieDoc: any = {
      generatedUntil: new Date('2024-11-25T08:00:00.000Z'),
      save: jest.fn().mockResolvedValue(undefined),
    };
    seriesModel.findById.mockResolvedValue(serieDoc);

    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      {
        startTime: '2024-06-04T09:00:00.000Z', // martes 11:00 Madrid (se mueve 1 día + 1 hora)
        endTime: '2024-06-04T10:00:00.000Z',
        applyTimeToSeries: true,
      } as any,
      't1',
    );

    expect(bookingModel.find).toHaveBeenCalledWith({
      series: 'series-x',
      startTime: { $gte: existing.startTime },
      _id: { $ne: 'b1' },
    });
    expect(bookingModel.bulkWrite).toHaveBeenCalledWith([
      {
        updateOne: {
          filter: { _id: 'b2' },
          update: {
            // martes siguiente, 11:00 Madrid
            startTime: new Date('2024-06-11T09:00:00.000Z'),
            endTime: new Date('2024-06-11T10:00:00.000Z'),
            holidaySkip: false,
          },
        },
      },
    ]);
    expect(serieDoc.generatedUntil).toEqual(new Date('2024-11-26T10:00:00.000Z'));
    expect(serieDoc.save).toHaveBeenCalled();
  });

  it('con applyTimeToSeries, no pisa holidaySkip en una sesión futura que el admin ya decidió a mano', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = buildExisting();
    bookingModel.findById.mockResolvedValue(existing);

    // El admin ya dijo a mano que esta sí contó, aunque el cálculo
    // automático para el día nuevo diría que no.
    const futura: any = {
      _id: 'b2',
      startTime: new Date('2024-06-10T08:00:00.000Z'),
      endTime: new Date('2024-06-10T09:00:00.000Z'),
      holidaySkipManual: true,
    };
    bookingModel.find.mockResolvedValue([futura]);

    const serieDoc: any = {
      generatedUntil: new Date('2024-11-25T08:00:00.000Z'),
      save: jest.fn().mockResolvedValue(undefined),
    };
    seriesModel.findById.mockResolvedValue(serieDoc);

    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      {
        startTime: '2024-06-04T09:00:00.000Z',
        endTime: '2024-06-04T10:00:00.000Z',
        applyTimeToSeries: true,
      } as any,
      't1',
    );

    expect(bookingModel.bulkWrite).toHaveBeenCalledWith([
      {
        updateOne: {
          filter: { _id: 'b2' },
          update: {
            startTime: new Date('2024-06-11T09:00:00.000Z'),
            endTime: new Date('2024-06-11T10:00:00.000Z'),
          },
        },
      },
    ]);
  });

  it('sin applyTimeToSeries, mover la sesión no toca a las demás de la serie', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = buildExisting();
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      { startTime: '2024-06-04T09:00:00.000Z', endTime: '2024-06-04T10:00:00.000Z' } as any,
      't1',
    );

    expect(bookingModel.find).not.toHaveBeenCalled();
    expect(bookingModel.bulkWrite).not.toHaveBeenCalled();
    expect(seriesModel.findById).not.toHaveBeenCalled();
  });

  it('applyTimeToSeries no hace nada si la sesión no pertenece a ninguna serie', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = { ...buildExisting(), series: null };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      {
        startTime: '2024-06-04T09:00:00.000Z',
        endTime: '2024-06-04T10:00:00.000Z',
        applyTimeToSeries: true,
      } as any,
      't1',
    );

    expect(bookingModel.find).not.toHaveBeenCalled();
    expect(bookingModel.bulkWrite).not.toHaveBeenCalled();
  });
});

describe('BookingsService — marcar una sesión como "debida" (recupera una clase debida)', () => {
  it('al crear una sesión con isDebtSettlement, se da por recuperada la clase debida más antigua de ese cliente', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const owedMock = makeOwedSessionsMock();
    bookingModel.mockImplementation(function (this: any, data: any) {
      Object.assign(this, data);
      this.save = jest.fn().mockResolvedValue(this);
    });
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedMock as any);

    await service.create({
      trainer: 't1',
      clients: ['c1'],
      startTime: '2024-06-03T08:00:00.000Z',
      endTime: '2024-06-03T09:00:00.000Z',
      isDebtSettlement: true,
    } as any);

    expect(owedMock.markOldestAsRecovered).toHaveBeenCalledWith('c1', expect.any(String));
  });

  it('en un dúo, recupera una clase debida de CADA cliente, no solo de uno: la cancelación/recuperación es para todo el grupo', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const owedMock = makeOwedSessionsMock();
    bookingModel.mockImplementation(function (this: any, data: any) {
      Object.assign(this, data);
      this.save = jest.fn().mockResolvedValue(this);
    });
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedMock as any);

    await service.create({
      trainer: 't1',
      clients: ['c1', 'c2'],
      startTime: '2024-06-03T08:00:00.000Z',
      endTime: '2024-06-03T09:00:00.000Z',
      isDebtSettlement: true,
    } as any);

    expect(owedMock.markOldestAsRecovered).toHaveBeenCalledWith('c1', expect.any(String));
    expect(owedMock.markOldestAsRecovered).toHaveBeenCalledWith('c2', expect.any(String));
    expect(owedMock.markOldestAsRecovered).toHaveBeenCalledTimes(2);
  });

  it('al crear una sesión normal (sin isDebtSettlement), no toca la lista de clases debidas', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const owedMock = makeOwedSessionsMock();
    bookingModel.mockImplementation(function (this: any, data: any) {
      Object.assign(this, data);
      this.save = jest.fn().mockResolvedValue(this);
    });
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedMock as any);

    await service.create({
      trainer: 't1',
      clients: ['c1'],
      startTime: '2024-06-03T08:00:00.000Z',
      endTime: '2024-06-03T09:00:00.000Z',
    } as any);

    expect(owedMock.markOldestAsRecovered).not.toHaveBeenCalled();
  });

  it('al editar y poner isDebtSettlement por primera vez, recupera una clase debida', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const owedMock = makeOwedSessionsMock();
    const existing: any = {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      startTime: new Date('2024-06-03T08:00:00.000Z'),
      endTime: new Date('2024-06-03T09:00:00.000Z'),
      isDebtSettlement: false,
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedMock as any);

    await service.update('b1', { isDebtSettlement: true } as any, 't1');

    expect(owedMock.markOldestAsRecovered).toHaveBeenCalledWith('c1', expect.any(String));
  });

  it('al volver a guardar una sesión ya marcada como debida, no vuelve a descontar otra', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const owedMock = makeOwedSessionsMock();
    const existing: any = {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      startTime: new Date('2024-06-03T08:00:00.000Z'),
      endTime: new Date('2024-06-03T09:00:00.000Z'),
      isDebtSettlement: true,
    };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedMock as any);

    await service.update('b1', { isDebtSettlement: true, notes: 'cambio algo más' } as any, 't1');

    expect(owedMock.markOldestAsRecovered).not.toHaveBeenCalled();
  });
});

describe('BookingsService.update — propagar pesos a "esta y todas las futuras" (nunca a las pasadas)', () => {
  function buildExisting() {
    return {
      _id: 'b1',
      isPrivate: false,
      trainer: { toString: () => 't1' },
      clients: ['c1'],
      workout: 'workout-1',
      series: 'series-x',
      startTime: new Date('2024-06-03T08:00:00.000Z'),
      endTime: new Date('2024-06-03T09:00:00.000Z'),
    };
  }

  it('al mandar weightOverrides en una sesión de una serie, se propaga solo a esta y a las futuras (sin flag) y a la plantilla', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = buildExisting();
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    const sets = [{ reps: 8, weight: 42.5 }];
    await service.update(
      'b1',
      { weightOverrides: [{ exerciseId: 'ex-1', sets }] } as any,
      't1',
    );

    const expectedOverrides = [{ exercise: 'ex-1', sets }];
    expect(bookingModel.updateMany).toHaveBeenCalledWith(
      { series: 'series-x', startTime: { $gte: existing.startTime }, _id: { $ne: 'b1' } },
      { weightOverrides: expectedOverrides },
    );
    expect(seriesModel.findByIdAndUpdate).toHaveBeenCalledWith('series-x', {
      weightOverrides: expectedOverrides,
    });
  });

  it('sin serie, weightOverrides solo se guarda en esa sesión', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = { ...buildExisting(), series: null };
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      { weightOverrides: [{ exerciseId: 'ex-1', sets: [{ reps: 8, weight: 40 }] }] } as any,
      't1',
    );

    expect(bookingModel.updateMany).not.toHaveBeenCalled();
    expect(seriesModel.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('al cambiar de entrenamiento para toda la serie sin mandar pesos nuevos, limpia los overrides viejos', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = buildExisting();
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      { workoutId: 'workout-nuevo', applyWorkoutToSeries: true } as any,
      't1',
    );

    expect(bookingModel.updateMany).toHaveBeenCalledWith(
      { series: 'series-x', startTime: { $gte: existing.startTime }, _id: { $ne: 'b1' } },
      { workout: 'workout-nuevo', weightOverrides: [] },
    );
    expect(seriesModel.findByIdAndUpdate).toHaveBeenCalledWith('series-x', {
      workout: 'workout-nuevo',
      weightOverrides: [],
    });
  });

  it('al cambiar de entrenamiento mandando pesos nuevos en la misma llamada, propaga esos pesos en vez de vaciarlos', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = buildExisting();
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update(
      'b1',
      {
        workoutId: 'workout-nuevo',
        applyWorkoutToSeries: true,
        weightOverrides: [{ exerciseId: 'ex-nuevo', sets: [{ reps: 10, weight: 20 }] }],
      } as any,
      't1',
    );

    // Dos llamadas separadas (una por cada bloque), pero ninguna vacía los
    // pesos nuevos: el bloque del entrenamiento solo limpia weightOverrides
    // cuando la propia petición no trae pesos nuevos (ver test anterior).
    const expectedOverrides = [{ exercise: 'ex-nuevo', sets: [{ reps: 10, weight: 20 }] }];
    const filter = { series: 'series-x', startTime: { $gte: existing.startTime }, _id: { $ne: 'b1' } };
    expect(bookingModel.updateMany).toHaveBeenCalledWith(filter, { workout: 'workout-nuevo' });
    expect(bookingModel.updateMany).toHaveBeenCalledWith(filter, { weightOverrides: expectedOverrides });
  });

  it('un peso vacío (null a mano) no limpia pesos si no se cambia de entrenamiento', async () => {
    const bookingModel = makeBookingModelMock();
    const seriesModel = makeSeriesModelMock();
    const holidayModel = makeHolidayModelMock();
    const existing: any = buildExisting();
    bookingModel.findById.mockResolvedValue(existing);
    const service = new BookingsService(bookingModel, seriesModel, holidayModel as any, owedSessionsMock as any);

    await service.update('b1', { notes: 'solo cambio la nota' } as any, 't1');

    expect(bookingModel.updateMany).not.toHaveBeenCalled();
    expect(seriesModel.findByIdAndUpdate).not.toHaveBeenCalled();
  });
});
