import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { WeightOverrideSlot, WeightOverrideSlotSchema } from './weight-override.schema';

export enum BookingStatus {
  ACTIVE = 'active',
  CANCELLED = 'cancelled',
}

@Schema({ timestamps: true })
export class Booking extends Document {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  trainer!: Types.ObjectId;

  @Prop({ type: [{ type: Types.ObjectId, ref: 'User' }], required: true })
  clients!: Types.ObjectId[];

  @Prop({ required: true })
  startTime!: Date;

  @Prop({ required: true })
  endTime!: Date;

  @Prop({ required: false })
  notes?: string;

  @Prop({ type: String, enum: BookingStatus, default: BookingStatus.ACTIVE })
  status!: BookingStatus;

  // Sesion personal del entrenador (bloquear su propio hueco, apuntarse
  // algo, etc.): solo la ve y la gestiona quien la creo (trainer). No se
  // puede cancelar, solo borrar.
  @Prop({ type: Boolean, default: false })
  isPrivate!: boolean;

  // Entrevista con un posible cliente (aún no está en la app, así que no
  // lleva clientes). A diferencia de una privada, la ve y gestiona
  // cualquier entrenador: solo cambia cómo se enseña (ver isPrivate).
  @Prop({ type: Boolean, default: false })
  isInterview!: boolean;

  // Entrenamiento asignado a esta sesion (opcional). Uno solo por sesion,
  // compartido por todos sus clientes si es dueto/trio.
  @Prop({ type: Types.ObjectId, ref: 'Workout', required: false })
  workout?: Types.ObjectId;

  // Peso/reps reales de ESTA sesion (no de la plantilla compartida, ver
  // weight-override.schema.ts): vacio = usar los de la plantilla. Al
  // editarlo se propaga a esta y a las futuras de la serie, nunca a las
  // pasadas (ver BookingsService.update).
  @Prop({ type: [WeightOverrideSlotSchema], default: [] })
  weightOverrides?: WeightOverrideSlot[];

  // Si esta sesion viene de una serie semanal (ver BookingSeries), aqui
  // se guarda cual. Sin valor: sesion puntual normal.
  @Prop({ type: Types.ObjectId, ref: 'BookingSeries', required: false })
  series?: Types.ObjectId;

  // Para sesiones de una serie que caen en festivo: no cuenta como
  // sesion dada (de cara a Contabilidad), pero se puede desmarcar a mano
  // por si esa clase concreta sí se dio pese al festivo.
  @Prop({ type: Boolean, default: false })
  holidaySkip!: boolean;

  // true cuando holidaySkip viene de una decisión explícita del admin
  // (formulario de editar) que contradice el cálculo automático: el
  // auto-heal de ensureHolidaySkipUpToDate/applyTimeToSeries no debe
  // pisarla la próxima vez que se liste o se mueva la serie.
  @Prop({ type: Boolean, default: false })
  holidaySkipManual!: boolean;

  // Esta sesión recupera una clase debida: no cuenta en Contabilidad para
  // NINGUNO de sus clientes (si se cancela o se da, es para todo el
  // grupo, no para uno suelto). Al ponerse (crear o editar), se da por
  // recuperada la más antigua de las clases debidas de CADA cliente de
  // la sesión (ver bookings.service).
  @Prop({ type: Boolean, default: false })
  isDebtSettlement!: boolean;
}

export const BookingSchema = SchemaFactory.createForClass(Booking);

// Esta colección es la que más crece: cada cliente deja unas 150 sesiones
// al año, y las series se generan con medio año de adelanto. Sin estos
// índices, listar una semana obliga a recorrerlas todas.
BookingSchema.index({ trainer: 1, startTime: 1 });
BookingSchema.index({ clients: 1, startTime: 1 });
// Vista sin filtrar por entrenador ni cliente (ver findAllInRange).
BookingSchema.index({ startTime: 1 });
// Al generar, borrar o mover una serie entera se buscan sus sesiones.
BookingSchema.index({ series: 1 });