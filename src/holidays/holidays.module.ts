import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { HolidaysService } from './holidays.service';
import { HolidaysController } from './holidays.controller';
import { Holiday, HolidaySchema } from './holidays.schema';
import { Booking, BookingSchema } from '../bookings/bookings.schema';

@Module({
  imports: [
    // Booking se registra aquí también (igual que BookingsModule registra
    // Holiday) para poder desmarcar holidaySkip al borrar un festivo, sin
    // crear una dependencia circular entre los dos módulos.
    MongooseModule.forFeature([
      { name: Holiday.name, schema: HolidaySchema },
      { name: Booking.name, schema: BookingSchema },
    ]),
  ],
  controllers: [HolidaysController],
  providers: [HolidaysService],
})
export class HolidaysModule {}
