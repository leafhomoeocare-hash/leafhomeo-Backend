const transporter = require("../config/email");
const { Doctor, User, Patient, Appointment } = require("../models");

const formatISTDateTime = (date) =>
  new Date(date).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

const formatISTTime = (date) =>
  new Date(date).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
  });

const formatINR = (amount) =>
  `₹${Number(amount || 0).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;

const renderLayout = (title, contentHtml) => `
  <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
    <div style="background: linear-gradient(135deg, #64a281 0%, #145656 100%); padding: 40px 30px; text-align: center; border-radius: 12px 12px 0 0;">
      <h1 style="color: white; margin: 0; font-size: 28px; font-weight: bold;">Leaf Homeo Care</h1>
      <p style="color: rgba(255,255,255,0.9); margin: 8px 0 0 0; font-size: 14px;">Natural Healing, Personalized Care</p>
    </div>
    <div style="background: #f9fafb; padding: 30px; border-radius: 0 0 12px 12px; border: 1px solid #e5e7eb; border-top: none;">
      <h2 style="color: #145656; margin-top: 0; font-size: 22px; font-weight: bold;">${title}</h2>
      ${contentHtml}
      <p style="color: #6b7280; margin-bottom: 0; font-size: 14px; margin-top: 25px;">Thank you,<br><strong style="color: #145656;">Leaf Homeo Team</strong></p>
    </div>
  </div>
`;

const sendMailSafe = async ({ to, subject, html }) => {
  if (!to) return;
  try {
    await transporter.sendMail({
      from: process.env.EMAIL_FROM || `"Leaf Homeo Care" <${process.env.EMAIL_USER}>`,
      to,
      subject,
      html,
    });
    console.log(`[DoctorEmail] Sent "${subject}" to ${to}`);
  } catch (error) {
    console.error(`[DoctorEmail] Failed to send "${subject}" to ${to}:`, error.message);
  }
};

const getPatientUser = async (patientId) => {
  const patient = await Patient.findByPk(patientId, {
    include: [{ model: User, as: "user", attributes: ["id", "name", "email", "mobile"] }],
  });
  return patient?.user || null;
};

const getDoctorUser = async (doctorId) => {
  const doctor = await Doctor.findByPk(doctorId, {
    include: [{ model: User, as: "user", attributes: ["id", "name", "email", "mobile"] }],
  });
  return doctor?.user || null;
};

/**
 * Notify doctor(s) when a patient books a new appointment.
 * - specific_doctor: email only that doctor
 * - any_doctor: email all active doctors
 */
const notifyNewAppointment = async (appointment) => {
  try {
    const patientUser = await getPatientUser(appointment.patientId);
    const patientName = patientUser?.name || "A patient";
    const when = formatISTDateTime(appointment.appointmentDateTime);

    let doctors = [];
    if (appointment.requestType === "specific_doctor" && appointment.doctorId) {
      const doctor = await Doctor.findByPk(appointment.doctorId, {
        where: { isDeleted: false },
        include: [{ model: User, as: "user", attributes: ["id", "name", "email"] }],
      });
      if (doctor) doctors = [doctor];
    } else {
      doctors = await Doctor.findAll({
        where: { isDeleted: false },
        include: [{ model: User, as: "user", attributes: ["id", "name", "email"] }],
      });
    }

    const requestLabel =
      appointment.requestType === "specific_doctor"
        ? "a consultation with you"
        : "an Any Doctor consultation request";

    await Promise.all(
      doctors.map((doctor) => {
        const doctorUser = doctor.user;
        if (!doctorUser?.email) return Promise.resolve();

        const html = renderLayout(
          "New Appointment Request",
          `
          <p style="color: #374151; line-height: 1.6; font-size: 15px;">Dear Dr. ${doctorUser.name || "Doctor"},</p>
          <p style="color: #374151; line-height: 1.6; font-size: 15px;">
            <strong>${patientName}</strong> has booked ${requestLabel} on
            <strong>${when}</strong> (IST).
          </p>
          ${appointment.reason ? `<p style="color: #374151; line-height: 1.6; font-size: 15px;"><strong>Reason:</strong> ${appointment.reason}</p>` : ""}
          <p style="color: #374151; line-height: 1.6; font-size: 15px;">Please log in to the doctor panel to accept or reject this request.</p>
          <div style="background: linear-gradient(135deg, #64a281 0%, #528f6e 100%); color: white; padding: 15px; border-radius: 8px; text-align: center; margin: 20px 0;">
            <p style="margin: 0; font-weight: bold; font-size: 15px;">Appointment ID: ${appointment.appointmentId || appointment.id}</p>
          </div>
        `
        );

        return sendMailSafe({
          to: doctorUser.email,
          subject: `New Appointment Request - ${patientName} - Leaf Homeo`,
          html,
        });
      })
    );
  } catch (error) {
    console.error("[DoctorEmail] notifyNewAppointment error:", error.message);
  }
};

/**
 * Notify the assigned doctor when patient payment is captured.
 */
const notifyPaymentReceived = async (appointmentId, payment) => {
  try {
    const appointment = await Appointment.findByPk(appointmentId, {
      include: [
        { model: Doctor, as: "doctor", attributes: ["id", "userId"] },
        { model: Patient, as: "patient", attributes: ["id", "userId"] },
      ],
    });

    if (!appointment?.doctorId) return;

    const doctorUser = await getDoctorUser(appointment.doctorId);
    const patientUser = await getPatientUser(appointment.patientId);
    if (!doctorUser?.email) return;

    const html = renderLayout(
      "Payment Received",
      `
      <p style="color: #374151; line-height: 1.6; font-size: 15px;">Dear Dr. ${doctorUser.name || "Doctor"},</p>
      <p style="color: #374151; line-height: 1.6; font-size: 15px;">
        Payment of <strong>${formatINR(payment?.amount)}</strong> has been received from
        <strong>${patientUser?.name || "the patient"}</strong> for the consultation scheduled on
        <strong>${formatISTDateTime(appointment.appointmentDateTime)}</strong> (IST).
      </p>
      <div style="background: linear-gradient(135deg, #145656 0%, #0f4444 100%); color: white; padding: 20px; border-radius: 8px; text-align: center; margin: 25px 0;">
        <p style="margin: 0 0 6px 0; font-weight: bold; font-size: 18px;">Payment Confirmed</p>
        <p style="margin: 0; font-size: 15px;">Amount: ${formatINR(payment?.amount)} | ${payment?.gateway || "razorpay"}</p>
      </div>
      <p style="color: #374151; line-height: 1.6; font-size: 15px;">The consultation is now confirmed. Please join the video call at the scheduled time.</p>
    `
    );

    await sendMailSafe({
      to: doctorUser.email,
      subject: `Payment Received - ${formatINR(payment?.amount)} - Leaf Homeo`,
      html,
    });
  } catch (error) {
    console.error("[DoctorEmail] notifyPaymentReceived error:", error.message);
  }
};

/**
 * Reminder email to doctor ~10 minutes before a PAID appointment.
 */
const notifyDoctorCallReminder = async (appointment) => {
  try {
    if (!appointment?.doctorId) return;

    const doctorUser = await getDoctorUser(appointment.doctorId);
    const patientUser = await getPatientUser(appointment.patientId);
    if (!doctorUser?.email) return;

    const html = renderLayout(
      "Consultation Starting Soon",
      `
      <p style="color: #374151; line-height: 1.6; font-size: 15px;">Dear Dr. ${doctorUser.name || "Doctor"},</p>
      <p style="color: #374151; line-height: 1.6; font-size: 15px;">
        Your video consultation with <strong>${patientUser?.name || "the patient"}</strong>
        is scheduled at <strong>${formatISTTime(appointment.appointmentDateTime)}</strong> IST
        (<strong>${formatISTDateTime(appointment.appointmentDateTime)}</strong>).
      </p>
      <p style="color: #374151; line-height: 1.6; font-size: 15px;">Payment has been completed. Please be ready to join the video call.</p>
      <div style="background: linear-gradient(135deg, #64a281 0%, #528f6e 100%); color: white; padding: 20px; border-radius: 8px; text-align: center; margin: 25px 0;">
        <p style="margin: 0; font-weight: bold; font-size: 16px;">🌿 Join on time for a seamless consultation</p>
      </div>
    `
    );

    await sendMailSafe({
      to: doctorUser.email,
      subject: `Reminder: Consultation at ${formatISTTime(appointment.appointmentDateTime)} - Leaf Homeo`,
      html,
    });
  } catch (error) {
    console.error("[DoctorEmail] notifyDoctorCallReminder error:", error.message);
  }
};

module.exports = {
  notifyNewAppointment,
  notifyPaymentReceived,
  notifyDoctorCallReminder,
};
