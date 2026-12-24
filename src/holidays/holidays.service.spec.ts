import { HolidaysService } from './holidays.service';

// Mismo estilo que bookings.service.spec.ts: nada aquí necesita una base
// de datos real, solo mocks mínimos de los modelos inyectados.
function makeHolidayModelMock() {
  return {
    findByIdAndDelete: jest.fn(),
  };
}

function makeBookingModelMock() {
  return {
    updateMany: jest.fn().mockResolvedValue({ modifiedCount: 0 }),
  };
}

describe('HolidaysService.remove — desmarcar sesiones futuras al borrar un festivo', () => {
  it('quita holidaySkip de las sesiones futuras de ese día, nunca de las pasadas', async () => {
    const realNow = Date.now;
    Date.now = () => new Date('2026-12-24T10:00:00.000Z').getTime();
    try {
      const holidayModel = makeHolidayModelMock();
      // Festivo del 1 de enero: en invierno Madrid va una hora por delante
      // de UTC (CET), así que su ventana real no es medianoche a
      // medianoche UTC.
      holidayModel.findByIdAndDelete.mockResolvedValue({
        _id: 'h1',
        date: new Date('2027-01-01T00:00:00.000Z'),
      });
      const bookingModel = makeBookingModelMock();
      const service = new HolidaysService(holidayModel as any, bookingModel as any);

      await service.remove('h1');

      expect(bookingModel.updateMany).toHaveBeenCalledWith(
        {
          startTime: { $gte: new Date('2026-12-31T23:00:00.000Z'), $lt: new Date('2027-01-01T23:00:00.000Z') },
          holidaySkip: true,
        },
        { $set: { holidaySkip: false } },
      );
    } finally {
      Date.now = realNow;
    }
  });

  it('si el festivo ya quedó en el pasado del todo, no toca ninguna sesión', async () => {
    const realNow = Date.now;
    Date.now = () => new Date('2026-12-24T10:00:00.000Z').getTime();
    try {
      const holidayModel = makeHolidayModelMock();
      holidayModel.findByIdAndDelete.mockResolvedValue({
        _id: 'h1',
        date: new Date('2025-01-01T00:00:00.000Z'),
      });
      const bookingModel = makeBookingModelMock();
      const service = new HolidaysService(holidayModel as any, bookingModel as any);

      await service.remove('h1');

      expect(bookingModel.updateMany).not.toHaveBeenCalled();
    } finally {
      Date.now = realNow;
    }
  });

  it('si el id no existe, lanza y no toca ninguna sesión', async () => {
    const holidayModel = makeHolidayModelMock();
    holidayModel.findByIdAndDelete.mockResolvedValue(null);
    const bookingModel = makeBookingModelMock();
    const service = new HolidaysService(holidayModel as any, bookingModel as any);

    await expect(service.remove('no-existe')).rejects.toThrow('Holiday with id no-existe not found');
    expect(bookingModel.updateMany).not.toHaveBeenCalled();
  });
});
