const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { User, Doctor, Patient,Appointment,Payment, Availability,Review, Consultation, Notification, Utility} = require("../models");
const { Op } = require("sequelize");
const nodemailer = require("nodemailer");
const crypto = require("crypto");
const JWT_SECRET = process.env.JWT_SECRET;
const Sequelize = require("sequelize");
const twilio = require('twilio');
const { AccessToken } = twilio.jwt;
const { VideoGrant } = AccessToken;
const shiprocketService = require("../services/shiprocket.service");
const doctorEmailService = require("../services/doctorEmail.service");
const sequelize = require("../config/database");

// Parse "YYYY-MM-DD HH:mm:ss" as IST wall-clock time (server runs in UTC).
// Date objects / timezone-aware strings are returned as-is.
const parseIST = (str) => {
  if (str instanceof Date) return str;
  const s = String(str).trim();
  const isWallTime = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s) && !/[+-]\d{2}:?\d{2}$|Z$/i.test(s);
  return new Date(isWallTime ? s.replace(' ', 'T') + '+05:30' : s);
};

exports.AvailabilitySlots = async (req,res,next )=>{
  try {
    const { doctorId, date } = req.body;
    console.log("=== AVAILABILITY SLOTS CHECK ===");
    console.log("Doctor ID:", doctorId);
    console.log("Selected Date:", date);

    if (!doctorId || !date) {
      return res.status(400).json({
        status: 0,
        message: "doctorId and date are required"
      });
    }

    // Validate doctor exists
    const doctor = await Doctor.findByPk(doctorId);
    if (!doctor) {
      console.log("ERROR: Doctor not found");
      return res.status(404).json({
        status: 0,
        message: "Doctor not found"
      });
    }
    console.log("Doctor found:", doctor.id);

    // Validate date format
    const selectedDate = new Date(date);
    if (isNaN(selectedDate.getTime())) {
      console.log("ERROR: Invalid date format");
      return res.status(400).json({
        status: 0,
        message: "Invalid date format"
      });
    }
    console.log("Parsed Date:", selectedDate);

    const dayOfWeek = selectedDate
      .toLocaleDateString("en-US", {
        weekday: "long",
      })
      .toLowerCase();
    console.log("Day of Week:", dayOfWeek);

    const availability = await Availability.findAll({
      where: {
        doctorId,
        dayOfWeek,
        isAvailable: true
      }
    });
    console.log("Available slots in DB:", availability.length);

    if (!availability.length) {
      console.log("No availability slots found for this day");
      return res.status(200).json({
        status: 1,
        slots: []
      });
    }

    const startOfDay = `${date} 00:00:00`;
    const endOfDay = `${date} 23:59:59`;
    console.log("Checking appointments between:", startOfDay, "and", endOfDay);

    const appointments = await Appointment.findAll({
      where: {
        doctorId,
        status: {
          [Op.notIn]: ["cancelled"]
        },
        appointmentDateTime: {
          [Op.between]: [startOfDay, endOfDay]
        }
      }
    });
    console.log("Booked appointments found:", appointments.length);

    const bookedSlots = appointments.map((a) => {
      const d = parseIST(a.appointmentDateTime);
      return d.toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Asia/Kolkata"
      });
    });
    console.log("Booked slot times:", bookedSlots);

    // Buffer time: 8 hours - slots should only be available 8 hours before current time
    const BUFFER_HOURS = 8;
    const now = new Date();
    const bufferTime = new Date(now.getTime() + BUFFER_HOURS * 60 * 60 * 1000);
    console.log("Current time:", now);
    console.log("Buffer time (8 hours from now):", bufferTime);

    const slots = availability.map((item) => {
      // Parse slot time to check against buffer
      const slotDateTime = parseIST(`${date} ${item.startTime}:00`);

      // Check if slot is within buffer time (both in IST)
      const isWithinBuffer = slotDateTime <= bufferTime;
      const isBooked = bookedSlots.includes(item.startTime);

      console.log(`Slot ${item.startTime}: DateTime=${slotDateTime}, WithinBuffer=${isWithinBuffer}, Booked=${isBooked}, Available=${!isBooked && !isWithinBuffer}`);

      return {
        id: item.id,
        time: item.startTime,
        available: !isBooked && !isWithinBuffer
      };
    });

    console.log("Final slots response:", slots);
    console.log("=== AVAILABILITY CHECK END ===");
    
    return res.status(200).json({
      status: 1,
      date,
      dayOfWeek,
      slots
    });

  } catch (error) {
    console.log("ERROR in AvailabilitySlots:", error);
    return res.status(500).json({
      status: 0,
      message: error.message
    });
  }
}
exports.AppointmentBooking = async (req, res, next) => {
  const transaction = await sequelize.transaction();

  try {
    const userId = req.user.id;
    console.log("=== BOOKING DEBUG ===");
    console.log("User ID:", userId);
    console.log("Request Body:", req.body);

    const patient = await Patient.findOne({
      where: {
        userId,
        isDeleted: false,
      },
      transaction,
    });

    if (!patient) {
      await transaction.rollback();
      console.log("ERROR: Patient profile not found");

      console.log(patient,"<<<<<patient>>>>>");

      return res.status(404).json({
        status: 0,
        message: "Patient profile not found",
      });
    }

    // Check if patient profile is complete
    if (!patient.IsCompleteProfile) {
      await transaction.rollback();
      console.log("ERROR: Patient profile is not complete");
      return res.status(400).json({
        status: 0,
        message: "Please complete your profile before booking an appointment",
      });
    }

    // Mobile number verification is mandatory before booking
    const patientUser = await User.findByPk(userId, { attributes: ["isPhoneVerified"] });
    if (!patientUser || !patientUser.isPhoneVerified) {
      await transaction.rollback();
      console.log("ERROR: Phone number not verified");
      return res.status(403).json({
        status: 0,
        message: "Please verify your mobile number before booking an appointment",
      });
    }

    const patientId = patient.id;
    const { doctorId, requestType, appointmentDateTime, reason } = req.body;

    console.log("Patient ID:", patientId);
    console.log("Request Type:", requestType);
    console.log("Doctor ID:", doctorId);
    console.log("Appointment DateTime:", appointmentDateTime);

    if (!requestType || !appointmentDateTime) {
      await transaction.rollback();
      console.log("ERROR: Required fields missing");
      return res.status(400).json({
        status: 0,
        message: "Required fields are missing",
      });
    }

    if (requestType === "specific_doctor" && !doctorId) {
      await transaction.rollback();
      console.log("ERROR: Doctor ID required for specific_doctor");
      return res.status(400).json({
        status: 0,
        message: "Doctor ID is required for specific doctor request",
      });
    }

    if (requestType === "specific_doctor") {
      const doctor = await Doctor.findByPk(doctorId, { 
        where: { isDeleted: false },
        transaction 
      });
      if (!doctor) {
        await transaction.rollback();
        return res.status(404).json({
          status: 0,
          message: "Doctor not found",
        });
      }

      // Parse date as IST time (incoming format is "YYYY-MM-DD HH:mm:ss" in IST)
      // Database now stores IST directly without timezone conversion
      const appointmentDate = parseIST(appointmentDateTime);

      // Use local day of week (not UTC) to match doctor's availability configuration
      const dayOfWeek = appointmentDate
        .toLocaleDateString("en-US", {
          weekday: "long",
          timeZone: "Asia/Kolkata"
        })
        .toLowerCase();

      // Use local time (not UTC) to match doctor's availability configuration
      const slotTime = appointmentDate.toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Asia/Kolkata"
      });

      console.log("Checking availability for:", { doctorId, dayOfWeek, startTime: slotTime });

      const availabilitySlot = await Availability.findOne({
        where: {
          doctorId,
          dayOfWeek,
          startTime: slotTime,
          isAvailable: true,
        },
        transaction,
      });

      console.log("Availability slot found:", availabilitySlot ? "YES" : "NO");
      if (!availabilitySlot) {
        console.log("ERROR: Slot not available");
        await transaction.rollback();
        return res.status(400).json({
          status: 0,
          message: "Selected time slot is not available for this doctor",
        });
      }

      if (!availabilitySlot) {
        await transaction.rollback();
        return res.status(400).json({
          status: 0,
          message: "Selected time slot is not available for this doctor",
        });
      }

      console.log("Checking for existing appointments on same slot...");

      // Use the date string directly since it's already in IST format
      const dateStr = appointmentDateTime.split(' ')[0];
      const startOfDay = `${dateStr} 00:00:00`;
      const endOfDay = `${dateStr} 23:59:59`;

      console.log("Checking appointments between:", startOfDay, "and", endOfDay);

      const existingAppointments = await Appointment.findAll({
        where: {
          doctorId,
          appointmentDateTime: {
            [Op.between]: [startOfDay, endOfDay]
          },
          status: { [Op.notIn]: ["cancelled"] },
        },
        transaction,
      });

      console.log("Found existing appointments on same day:", existingAppointments.length);

      // Check if any existing appointment has the same slot time
      for (const existing of existingAppointments) {
        const existingSlotTime = parseIST(existing.appointmentDateTime).toLocaleTimeString("en-GB", {
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "Asia/Kolkata"
        });

        console.log("Existing appointment slot:", existingSlotTime, "Requested slot:", slotTime);

        if (existingSlotTime === slotTime) {
          console.log("ERROR: Slot already booked by appointment:", existing.id);
          await transaction.rollback();
          return res.status(400).json({
            status: 0,
            message: "This time slot is already booked",
          });
        }
      }
    }

    const appointment = await Appointment.create(
      {
        patientId,
        doctorId: requestType === "specific_doctor" ? doctorId : null,
        requestType,
        appointmentDateTime: parseIST(appointmentDateTime),
        reason,
      },
      { transaction }
    );

    appointment.appointmentId = `APT-${String(appointment.id).padStart(5, "0")}`;
    await appointment.save({ transaction });

    if (requestType === "specific_doctor") {
      const doctor = await Doctor.findByPk(doctorId, { transaction });

      await Notification.create(
        {
          userId: doctor.userId,
          senderId: userId,
          title: "New Appointment Request",
          message: "You have received a new appointment request.",
          type: "appointment",
          referenceId: appointment.id,
        },
        { transaction }
      );
    } else if (requestType === "any_doctor") {
      const doctors = await Doctor.findAll({
        attributes: ["userId"],
        where: {
          isDeleted: false,
        },
        transaction,
      });

      const notifications = doctors.map((doc) => ({
        userId: doc.userId,
        senderId: userId,
        title: "New Appointment Request",
        message: "A patient has requested a consultation.",
        type: "appointment",
        referenceId: appointment.id,
        isRead: false,
      }));

      await Notification.bulkCreate(notifications, { transaction });
    }

    await transaction.commit();
    console.log("✅ SUCCESS: APPOINTMENT BOOKED!");

    // Notify doctor(s) by email (non-blocking - booking already committed)
    doctorEmailService.notifyNewAppointment(appointment).catch((emailErr) => {
      console.error("Doctor appointment email failed:", emailErr.message);
    });

    return res.status(201).json({
      status: 1,
      message: "Appointment booked successfully",
      data: appointment,
    });
  } catch (error) {
    await transaction.rollback();
    console.error("❌ CRITICAL ERROR IN APPOINTMENT BOOKING:", error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
      errorDetails: error.message,
    });
  }
};

exports.UpcomingAppointments = async (req, res) => {
  try {

    const userId = req.user.id;

    const patient = await Patient.findOne({
      where: { 
        userId,
        isDeleted: false,
      }
    });

    if (!patient) {
      return res.status(404).json({
        status: 0,
        message: "Patient profile not found",
      });
    }

    const appointments = await Appointment.findAll({

      where: {

        patientId: patient.id,

        appointmentDateTime: {
          [Op.gte]: new Date(),
        },

        status: {
          [Op.notIn]: [
            "cancelled",
            "completed",
            "rejected"
          ]
        }

      },

      include: [

        {

          model: Doctor,

          as: "doctor",

          attributes: [

            "id",
            "userId",
            "specialization",
            "experience",
            "qualification",
            "consultationFee"

          ],

          include: [

            {

              model: User,

              as: "user",

              attributes: [

                "name",
                "image"

              ]

            }

          ]

        }

      ],

      order: [

        ["appointmentDateTime", "ASC"]

      ]

    });

    const data = appointments.map(item => ({

      appointmentId:
        item.id,

      appointmentDateTime:
        item.appointmentDateTime,

      status:
        item.status,

      acceptedAt:
        item.acceptedAt,

      reason:
        item.reason,

      doctorId:
        item.doctor?.id,

      doctorUserId:
        item.doctor?.userId,

      doctorName:
        item.doctor?.user?.name,

      doctorImage:
        item.doctor?.user?.image ? `${process.env.API_URL || 'http://localhost:5000'}/${item.doctor?.user?.image}` : null,

      specialization:
        item.doctor?.specialization,

      experience:
        item.doctor?.experience,

      qualification:
        item.doctor?.qualification,

      consultationFee:
        item.doctor?.consultationFee

    }));

    return res.status(200).json({

      status: 1,

      message:
        "Upcoming appointments retrieved successfully",

      data

    });

  }

  catch (error) {

    console.log(error);

    return res.status(500).json({

      status: 0,

      message:
        "Something went wrong"

    });

  }

};
exports.myAppointments = async (req, res) => {
  try {
    const userId = req.user.id;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const offset = (page - 1) * limit;

    const patient = await Patient.findOne({
      where: { 
        userId,
        isDeleted: false,
      }
    });

    if (!patient) {
      return res.status(404).json({
        status: 0,
        message: "Patient profile not found"
      });
    }

    const { count, rows: appointments } = await Appointment.findAndCountAll({
      where: {
        patientId: patient.id
      },

      attributes: [
        "id",
        "status",
        "appointmentDateTime",
        "reason",
        "appointmentId",
        "requestType",
        "shippingStatus",
        "trackerId",
        "trackingUrl",
        "courierName"
      ],

      include: [
        {
          model: Doctor,
          as: "doctor",
          attributes: ["id", "userId", "consultationFee", "specialization", "experience", "qualification"],
          required: false,

          include: [
            {
              model: User,
              as: "user",
              attributes: [
                "name",
                "image"
              ]
            }
          ]
        },
        {
          model: Payment,
          as: "payment",
          attributes: ["status", "amount"],
          required: false
        },
        {
          model: Review,
          as: "review",
          attributes: ["id"],
          required: false
        }
      ],

      order: [
        ["appointmentDateTime", "DESC"]
      ],
      limit,
      offset
    });

    // Any Doctor appointments use fixed fee from utility table
    let anyDoctorFee = null;
    if (appointments.some((a) => a.requestType === "any_doctor")) {
      const utility = await Utility.findOne({ order: [["id", "DESC"]] });
      anyDoctorFee = utility ? Number(utility.anydoctorFee) : null;
    }

    const result = appointments.map(item => ({
      id: item.id,
      doctorUserId: item.doctor?.userId || null,
      doctorName: item.doctor?.user?.name || null,
      doctorImage: item.doctor?.user?.image ? `${process.env.API_URL || 'http://localhost:5000'}/${item.doctor?.user?.image}` : null,
      status: item.status,
      appointmentDateTime: item.appointmentDateTime,
      appointmentId: item.appointmentId,
      reason: item.reason,
      consultationFee: item.requestType === "any_doctor" ? anyDoctorFee : (item.doctor?.consultationFee || null),
      requestType: item.requestType,
      specialization: item.doctor?.specialization || null,
      experience: item.doctor?.experience || null,
      qualification: item.doctor?.qualification || null,
      paymentStatus: item.payment?.status || 'pending',
      paymentAmount: item.payment?.amount || null,
      shippingStatus: item.shippingStatus || null,
      trackerId: item.trackerId || null,
      hasReviewed: !!item.review,
      trackingUrl: item.trackingUrl || null,
      courierName: item.courierName || null
    }));

    return res.status(200).json({
      status: 1,
      message: "Appointments fetched successfully",
      data: result,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(count / limit),
        totalItems: count,
        itemsPerPage: limit
      }
    });

  } catch (error) {
    console.error(error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
      error: error.message
    });
  }
};


exports.CancelAppointment = async (req, res) => {
  try {
    const userId = req.user.id;
    const { appointmentId } = req.body;

    const patient = await Patient.findOne({
      where: { 
        userId,
        isDeleted: false,
      },
    });

    if (!patient) {
      return res.status(404).json({
        status: 0,
        message: "Patient profile not found",
      });
    }

    const appointment = await Appointment.findByPk(appointmentId, {
      include: [
        {
          model: Doctor,
          as: "doctor",
          attributes: ["userId"],
        },
      ],
    });

    if (!appointment) {
      return res.status(404).json({
        status: 0,
        message: "Appointment not found",
      });
    }

    // Patient can cancel only their own appointment
    if (appointment.patientId !== patient.id) {
      return res.status(403).json({
        status: 0,
        message: "Unauthorized access",
      });
    }

    if (appointment.status === "cancelled") {
      return res.status(400).json({
        status: 0,
        message: "Appointment is already cancelled",
      });
    }

    // Update appointment status
    await appointment.update({
      status: "cancelled",
    });

    // Notify doctor only if a doctor is assigned
    if (appointment.doctor?.userId) {
      await Notification.create({
        userId: appointment.doctor.userId,
        senderId: req.user.id,
        title: "Appointment Cancelled",
        message: "A patient has cancelled their appointment.",
        type: "appointment",
        referenceId: appointment.id,
      });
    }

    return res.status(200).json({
      status: 1,
      message: "Appointment cancelled successfully",
      data: appointment,
    });

  } catch (error) {
    console.error(error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
      error: error.message,
    });
  }
};
exports.GetVideoToken = async (req, res) => {
  try {
    const { appointmentId } = req.body;
    console.log("GetVideoToken called with appointmentId:", appointmentId);

    if (!appointmentId || appointmentId === "undefined" || isNaN(parseInt(appointmentId))) {
      return res.status(400).json({
        status: 0,
        message: "appointmentId is required and must be a valid integer."
      });
    }

    // Retrieve the appointment along with patient & doctor user references
    const appointment = await Appointment.findByPk(appointmentId, {
      include: [
        {
          model: Patient,
          as: "patient",
          attributes: ["id", "userId"],
          include: [{ model: User, as: "user", attributes: ["name"] }],
        },
        {
          model: Doctor,
          as: "doctor",
          attributes: ["id", "userId"],
          include: [{ model: User, as: "user", attributes: ["name"] }],
        },
      ]
    });

    console.log("Appointment found:", appointment ? "Yes" : "No");
    console.log("Appointment status:", appointment?.status);
    console.log("Room name:", appointment?.roomName);

    // Validate that the appointment exists and is accepted
    if (!appointment || appointment.status !== 'paid') {
      return res.status(403).json({
        status: 0,
        message: "Video call access is not permitted for this appointment."
      });
    }

    // Verify the requesting user is either the patient or the doctor
    const userId = req.user.id;
    const isPatient = appointment.patient && appointment.patient.userId === userId;
    const isDoctor = appointment.doctor && appointment.doctor.userId === userId;

    console.log("User ID:", userId);
    console.log("Is patient:", isPatient);
    console.log("Is doctor:", isDoctor);

    if (!isPatient && !isDoctor) {
      return res.status(403).json({
        status: 0,
        message: "You are not authorized to join this call."
      });
    }

    // Ensure room exists
    if (!appointment.roomName) {
      return res.status(400).json({
        status: 0,
        message: "Room not found for this appointment."
      });
    }

    console.log("Twilio credentials check:");
    console.log("Account SID:", process.env.TWILIO_ACCOUNT_SID ? "Set" : "Not set");
    console.log("API Key:", process.env.TWILIO_API_KEY ? "Set" : "Not set");
    console.log("API Secret:", process.env.TWILIO_API_SECRET ? "Set" : "Not set");
    console.log("Room name for token:", appointment.roomName);
    console.log("Requesting User ID:", userId);
    console.log("Patient ID:", appointment.patientId);
    console.log("Patient User ID:", appointment.patient?.userId);
    console.log("Doctor ID:", appointment.doctorId);
    console.log("Doctor User ID:", appointment.doctor?.userId);
    console.log("User role:", isDoctor ? "doctor" : "patient");

    // Create unique identity based on role and actual appointment IDs (not JWT user ID)
    // This prevents issues when testing with same browser/session
    const uniqueIdentity = isDoctor 
      ? `doctor_${appointment.doctorId}` 
      : `patient_${appointment.patientId}`;
    
    console.log("Unique identity for token:", uniqueIdentity);

    // Create the Twilio Access Token with enhanced configuration
    const token = new AccessToken(
      process.env.TWILIO_ACCOUNT_SID,
      process.env.TWILIO_API_KEY,
      process.env.TWILIO_API_SECRET,
      { 
        identity: uniqueIdentity,
        ttl: 3600 // 1 hour expiry
      }
    );

    // Grant access to the specific room created during acceptance
    const videoGrant = new VideoGrant({
      room: appointment.roomName
    });
    token.addGrant(videoGrant);

    const jwtToken = token.toJwt();
    console.log("Token generated successfully for room:", appointment.roomName);

    // Return the token and room name to the frontend
    return res.status(200).json({
      status: 1,
      message: "Token generated successfully.",
      data: {
        token: jwtToken,
        roomName: appointment.roomName,
        role: isDoctor ? "doctor" : "patient",
        identity: uniqueIdentity,
        otherPartyName: isDoctor
          ? appointment.patient?.user?.name || null
          : appointment.doctor?.user?.name || null,
      }
    });

  } catch (error) {
    console.error("Error generating video token:", error);
    return res.status(500).json({
      status: 0,
      message: "Internal server error occurred while generating token."
    });
  }
};

exports.EndVideoCall = async (req, res) => {
  try {
    const { appointmentId } = req.body;
    const userId = req.user.id;

    if (!appointmentId) {
      return res.status(400).json({
        status: 0,
        message: "appointmentId is required."
      });
    }

    const appointment = await Appointment.findByPk(appointmentId, {
      include: [
        { model: Patient, as: "patient", attributes: ["id", "userId"] },
        { model: Doctor, as: "doctor", attributes: ["id", "userId"] }
      ]
    });

    if (!appointment) {
      return res.status(404).json({
        status: 0,
        message: "Appointment not found."
      });
    }

    // Verify authorization
    const isPatient = appointment.patient && appointment.patient.userId === userId;
    const isDoctor = appointment.doctor && appointment.doctor.userId === userId;

    if (!isPatient && !isDoctor) {
      return res.status(403).json({
        status: 0,
        message: "You are not authorized to end this call."
      });
    }

    // Mark which user ended the call
    if (isPatient) {
      appointment.patientEndedCall = true;
    } else if (isDoctor) {
      appointment.doctorEndedCall = true;
      // If doctor ends the call, force patient to end as well
      appointment.patientEndedCall = true;
    }

    // Only complete appointment if both parties have ended the call
    if (appointment.patientEndedCall && appointment.doctorEndedCall) {
      appointment.status = 'completed';
      appointment.completedAt = new Date();
    }

    await appointment.save();

    // Clean up Twilio room (optional - rooms auto-expire)
    // Only clean up room if both parties have ended the call and appointment is completed
    try {
      if (appointment.patientEndedCall && appointment.doctorEndedCall) {
        const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
        const room = await twilioClient.video.v1.rooms(appointment.roomName).fetch();
        
        // Only complete the room if both participants have left and appointment is completed
        if (room && room.status === 'in-progress' && room.participants.size === 0) {
          await twilioClient.video.v1.rooms(appointment.roomName).update({ status: 'completed' });
          console.log(`Twilio room ${appointment.roomName} completed after both parties ended call`);
        }
      }
    } catch (roomError) {
      console.log('Room cleanup note:', roomError.message);
      // Don't fail the request if room cleanup fails
    }

    return res.status(200).json({
      status: 1,
      message: appointment.patientEndedCall && appointment.doctorEndedCall 
        ? "Video call ended successfully. Appointment completed."
        : "Video call ended. Waiting for other participant to end the call.",
      data: appointment
    });

  } catch (error) {
    console.error("Error ending video call:", error);
    return res.status(500).json({
      status: 0,
      message: "Internal server error occurred while ending call."
    });
  }
};
exports.AppointmentDetails = async (req, res) => {
  try {
    const { appointmentId } = req.body;

    if (!appointmentId) {
      return res.status(400).json({ status: 0, message: "appointmentId is required" });
    }

    const appointment = await Appointment.findOne({
      where: { id: appointmentId },
      attributes: [
        "id",
        "appointmentId",
        "status",
        "requestType",
        "appointmentDateTime",
        "reason",
        "createdAt",
        "acceptedAt",
        "shippingStatus",
        "trackerId",
        "trackingUrl",
        "courierName"
      ],
      include: [
        {
          model: Doctor,
          as: "doctor",
          attributes: ["id", "specialization", "qualification", "experience", "consultationFee", "bio"],
          include: [
            {
              model: User,
              as: "user",
              attributes: ["id", "name", "image"],
            },
          ],
        },
        {
          model: Patient,
          as: "patient",
          attributes: ["id", "userId"],
          include: [
            {
              model: User,
              as: "user",
              attributes: ["id", "name", "mobile", "image"],
            },
          ],
        },
      ],
    });

    if (!appointment) {
      return res.status(404).json({ status: 0, message: "Appointment not found" });
    }

    // For doctors viewing an appointment that belongs to another doctor
    // (e.g. past appointments shown in chat), flag it so the UI can
    // hide action buttons like Accept/Reject.
    let isOwnAppointment = true;
    if (req.user.role === "doctor") {
      const ownDoctor = await Doctor.findOne({ where: { userId: req.user.id }, attributes: ["id"] });
      isOwnAppointment = !!ownDoctor && appointment.doctorId === ownDoctor.id;
    }

    // Check if review already exists for this appointment
    const existingReview = await Review.findOne({
      where: { appointmentId: appointment.id }
    });

    console.log("Existing review for appointment", appointment.id, ":", existingReview);

    // Fee charged: any_doctor uses utility table fee, specific doctor uses doctor's consultationFee
    let consultationFee = appointment.doctor?.consultationFee || null;
    if (appointment.requestType === "any_doctor") {
      const utility = await Utility.findOne({ order: [["id", "DESC"]] });
      consultationFee = utility ? Number(utility.anydoctorFee) : null;
    }

    const doctorData = appointment.doctor
      ? {
          id: appointment.doctor.id,
          name: appointment.doctor.user?.name || null,
          image: appointment.doctor.user?.image || null,
          specialization: appointment.doctor.specialization,
          qualification: appointment.doctor.qualification,
          experience: appointment.doctor.experience,
          consultationFee: consultationFee,}
      : null;

    const responseData = {
      id: appointment.id,
      appointmentId:appointment.appointmentId,
      status: appointment.status,
      requestType: appointment.requestType,
      appointmentDateTime: appointment.appointmentDateTime,
      reason: appointment.reason,
      createdAt: appointment.createdAt,
      acceptedAt: appointment.acceptedAt,
      doctor: doctorData,
      consultationFee: consultationFee,
      shippingStatus: appointment.shippingStatus,
      trackerId: appointment.trackerId,
      trackingUrl: appointment.trackingUrl,
      courierName: appointment.courierName,
      hasReviewed: !!existingReview,
      isOwnAppointment,
      patient: appointment.patient
        ? {
            id: appointment.patient.id,
            userId: appointment.patient.userId,
            name: appointment.patient.user?.name || null,
            mobile: appointment.patient.user?.mobile || null,
            image: appointment.patient.user?.image || null,
          }
        : null

    };

    return res.status(200).json({
      status: 1,
      message: "Appointment details fetched successfully",
      data: responseData,
    });
  } catch (error) {
    console.error("AppointmentDetails error:", error);
    return res.status(500).json({ status: 0, message: "Something went wrong", error: error.message });
  }
};
exports.Review = async (req, res) => {
  try {
    const userId = req.user.id;
    console.log(userId,"USER");
    

    const { appointmentId, rating, review } = req.body;
    console.log(req.body, "body");
    

    if (!appointmentId || !rating) {
      return res.status(400).json({
        status: 0,
        message: "Appointment ID and rating are required",
      });
    }

    const patient = await Patient.findOne({
      where: { 
        userId,
        isDeleted: false,
      },
    });

    if (!patient) {
      return res.status(404).json({
        status: 0,
        message: "Patient not found",
      });
    }

    const appointment = await Appointment.findOne({
      where: {
        id: appointmentId,
        patientId: patient.id,
        status: "completed",
      },
    });

    if (!appointment) {
      return res.status(404).json({
        status: 0,
        message: "Completed appointment not found",
      });
    }

    const alreadyReviewed = await Review.findOne({
      where: {
        appointmentId,
      },
    });

    if (alreadyReviewed) {
      return res.status(400).json({
        status: 0,
        message: "Review already submitted for this appointment",
      });
    }

    await Review.create({
      appointmentId,
      doctorId: appointment.doctorId,
      patientId: patient.id,
      rating,
      review,
    });

    return res.status(201).json({
      status: 1,
      message: "Review submitted successfully",
    });
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      status: 0,
      message: "Internal server error",
    });
  }
};

exports.SubmitConsultation = async (req, res) => {
  try {
    const userId = req.user.id;
    const {
      appointmentId,
      chiefComplaints,
      appetite,
      thirst,
      desire,
      aversion,
      habits,
      stool,
      urine,
      perspiration,
      menWomen,
      sleep,
      dream,
      thermal,
      amelioration,
      aggravation,
      otherComplaints,
      levelsOfHealth,
      perception,
      callDuration
    } = req.body;

    const isDraft = req.body.isDraft === 'true' || req.body.isDraft === true || req.body.isDraft === '1';

    console.log('Submit consultation request body:', req.body);
    console.log('Files:', req.files);

    if (!appointmentId || (!isDraft && !chiefComplaints)) {
      return res.status(400).json({
        status: 0,
        message: isDraft
          ? "Appointment ID is required"
          : "Appointment ID and chief complaints are required",
      });
    }

    // Handle screenshots - store file paths
    let screenshotPaths = [];
    if (req.files && req.files.length > 0) {
      screenshotPaths = req.files.map(file => `/uploads/${file.filename}`);
    }

    // Parse existing screenshots from frontend
    let existingScreenshots = [];
    if (req.body.existingScreenshots) {
      try {
        existingScreenshots = JSON.parse(req.body.existingScreenshots);
      } catch (e) {
        console.error("Error parsing existing screenshots:", e);
      }
    }

    const doctor = await Doctor.findOne({
      where: { 
        userId,
        isDeleted: false,
      },
    });

    if (!doctor) {
      return res.status(404).json({
        status: 0,
        message: "Doctor not found",
      });
    }

    const appointment = await Appointment.findOne({
      where: {
        id: appointmentId,
        doctorId: doctor.id,
      },
      include: [
        { 
          model: Patient, 
          as: "patient", 
          attributes: ["id", "userId"],
          include: [
            {
              model: User,
              as: "user",
              attributes: ["id", "name", "mobile", "email"]
            }
          ]
        }
      ]
    });

    if (!appointment) {
      return res.status(404).json({
        status: 0,
        message: "Appointment not found or unauthorized",
      });
    }

    // Check if consultation already exists
    const existingConsultation = await Consultation.findOne({
      where: { appointmentId }
    });

    // Submitted consultations are final - no further edits allowed
    if (existingConsultation && existingConsultation.status === 'submitted') {
      return res.status(400).json({
        status: 0,
        message: "Consultation already submitted and cannot be edited",
      });
    }

    if (existingConsultation) {
      // Merge existing screenshots with new ones
      let allScreenshots = [...existingScreenshots];
      
      // Add new screenshots
      if (screenshotPaths.length > 0) {
        allScreenshots = [...allScreenshots, ...screenshotPaths];
      }

      // Update existing consultation
      await existingConsultation.update({
        chiefComplaints,
        appetite,
        thirst,
        desire,
        aversion,
        habits,
        stool,
        urine,
        perspiration,
        menWomen,
        sleep,
        dream,
        thermal,
        amelioration,
        aggravation,
        otherComplaints,
        levelsOfHealth,
        perception: perception || existingConsultation.perception,
        screenshots: allScreenshots.length > 0 ? JSON.stringify(allScreenshots) : null,
        callDuration: callDuration || existingConsultation.callDuration,
        status: isDraft ? 'draft' : 'submitted',
      });

      // Return updated consultation with patient details
      const consultationWithPatient = await Consultation.findOne({
        where: { id: existingConsultation.id },
        include: [
          {
            model: Patient,
            as: "patient",
            attributes: ["id", "userId", "houseNumber", "addressLine1", "addressLine2", "landmark", "city", "state", "pincode", "country"],
            include: [
              {
                model: User,
                as: "user",
                attributes: ["id", "name", "mobile", "email"]
              }
            ]
          }
        ]
      });

      // Update appointment with consultationId
      await Appointment.update(
        { consultationId: existingConsultation.id },
        { where: { id: appointmentId } }
      );

      return res.status(200).json({
        status: 1,
        message: "Consultation updated successfully",
        data: consultationWithPatient,
      });
    }

    // Create consultation
    const consultation = await Consultation.create({
      appointmentId,
      doctorId: doctor.id,
      patientId: appointment.patientId,
      chiefComplaints,
      appetite,
      thirst,
      desire,
      aversion,
      habits,
      stool,
      urine,
      perspiration,
      menWomen,
      sleep,
      dream,
      thermal,
      amelioration,
      aggravation,
      otherComplaints,
      levelsOfHealth,
      perception: perception || null,
      screenshots: screenshotPaths.length > 0 ? JSON.stringify(screenshotPaths) : null,
      callDuration: callDuration || null,
      status: isDraft ? 'draft' : 'submitted',
    });

    // Return consultation with patient details for admin
    const consultationWithPatient = await Consultation.findOne({
      where: { id: consultation.id },
      include: [
        {
          model: Patient,
          as: "patient",
          attributes: ["id", "userId", "houseNumber", "addressLine1", "addressLine2", "landmark", "city", "state", "pincode", "country"],
          include: [
            {
              model: User,
              as: "user",
              attributes: ["id", "name", "mobile", "email"]
            }
          ]
        }
      ]
    });

    // Update appointment with consultationId
    await Appointment.update(
      { consultationId: consultation.id },
      { where: { id: appointmentId } }
    );

    return res.status(201).json({
      status: 1,
      message: "Consultation submitted successfully",
      data: consultationWithPatient,
    });
  } catch (error) {
    console.error("Error submitting consultation:", error);
    return res.status(500).json({
      status: 0,
      message: "Internal server error",
      error: error.message,
    });
  }
};

exports.getConsultationById = async (req, res) => {
  try {
    const { consultationId } = req.params;

    const consultation = await Consultation.findOne({
      where: { id: consultationId },
      include: [
        {
          model: Patient,
          as: "patient",
          attributes: ["id", "userId", "houseNumber", "addressLine1", "addressLine2", "landmark", "city", "state", "pincode", "country"],
          include: [
            {
              model: User,
              as: "user",
              attributes: ["id", "name", "mobile", "email"]
            }
          ]
        },
        {
          model: Appointment,
          as: "appointment",
          attributes: ["id", "appointmentId", "appointmentDateTime", "status"]
        }
      ]
    });

    if (!consultation) {
      return res.status(404).json({
        status: 0,
        message: "Consultation not found",
      });
    }

    return res.status(200).json({
      status: 1,
      message: "Consultation retrieved successfully",
      data: consultation,
    });
  } catch (error) {
    console.error("Error getting consultation:", error);
    return res.status(500).json({
      status: 0,
      message: "Internal server error",
      error: error.message,
    });
  }
};

exports.getConsultationByAppointmentId = async (req, res) => {
  try {
    const { appointmentId } = req.params;

    const consultation = await Consultation.findOne({
      where: { appointmentId },
      include: [
        {
          model: Patient,
          as: "patient",
          attributes: ["id", "userId", "houseNumber", "addressLine1", "addressLine2", "landmark", "city", "state", "pincode", "country"],
          include: [
            {
              model: User,
              as: "user",
              attributes: ["id", "name", "mobile", "email"]
            }
          ]
        },
        {
          model: Appointment,
          as: "appointment",
          attributes: ["id", "appointmentId", "appointmentDateTime", "status"]
        }
      ]
    });

    if (!consultation) {
      return res.status(404).json({
        status: 0,
        message: "Consultation not found",
      });
    }

    return res.status(200).json({
      status: 1,
      message: "Consultation retrieved successfully",
      data: consultation,
    });
  } catch (error) {
    console.error("Error getting consultation by appointment:", error);
    return res.status(500).json({
      status: 0,
      message: "Internal server error",
      error: error.message,
    });
  }
};

exports.getPatientPastConsultations = async (req, res) => {
  try {
    const { patientId } = req.params;

    const consultations = await Consultation.findAll({
      where: { patientId },
      include: [
        {
          model: Appointment,
          as: "appointment",
          attributes: ["id", "appointmentId", "appointmentDateTime", "status"],
          where: {
            status: "completed"
          }
        }
      ],
      order: [
        [{ model: Appointment, as: "appointment" }, "appointmentDateTime", "DESC"]
      ]
    });

    return res.status(200).json({
      status: 1,
      message: "Past consultations retrieved successfully",
      data: consultations,
    });
  } catch (error) {
    console.error("Error getting patient past consultations:", error);
    return res.status(500).json({
      status: 0,
      message: "Internal server error",
      error: error.message,
    });
  }
};

exports.updateShippingStatus = async (req, res) => {
  try {
    const { appointmentId } = req.params;
    const { shippingStatus, trackerId } = req.body;

    console.log("Update shipping status request:", { appointmentId, shippingStatus, trackerId });

    if (!appointmentId || !shippingStatus) {
      return res.status(400).json({
        status: 0,
        message: "Appointment ID and shipping status are required"
      });
    }

    const validStatuses = ['draft', 'prepared', 'ready_to_transit', 'in_transit'];
    if (!validStatuses.includes(shippingStatus)) {
      return res.status(400).json({
        status: 0,
        message: "Invalid shipping status"
      });
    }

    const appointment = await Appointment.findByPk(appointmentId);

    if (!appointment) {
      return res.status(404).json({
        status: 0,
        message: "Appointment not found"
      });
    }

    // Validate forward-only status transitions
    const statusFlow = {
      draft: ['prepared'],
      prepared: ['ready_to_transit'],
      ready_to_transit: ['in_transit'],
      in_transit: []
    };

    const currentStatus = appointment.shippingStatus || 'draft';
    const allowedNextStatuses = statusFlow[currentStatus] || [];

    if (!allowedNextStatuses.includes(shippingStatus)) {
      return res.status(400).json({
        status: 0,
        message: "Invalid status transition. Can only move forward in shipping status."
      });
    }

    const updateData = { shippingStatus };

    // Shiprocket integration when status is ready_to_transit
    if (shippingStatus === 'ready_to_transit' && shiprocketService.isEnabled()) {
      console.log("Creating Shiprocket order for appointment:", appointment.id);
      
      try {
        const patient = await Patient.findByPk(appointment.patientId, {
          include: [
            {
              model: User,
              as: "user",
              attributes: ["id", "name", "mobile", "email"]
            }
          ]
        });

        const patientAddress = {
          name: patient?.user?.name || "Patient",
          email: patient?.user?.email || "",
          mobile: patient?.user?.mobile || "",
          addressLine1: patient?.addressLine1 || "",
          addressLine2: patient?.addressLine2 || "",
          city: patient?.city || "",
          state: patient?.state || "",
          pincode: patient?.pincode || "",
          country: patient?.country || "India"
        };

        const orderData = shiprocketService.formatOrderData(appointment, patientAddress);
        const shiprocketResult = await shiprocketService.createOrder(orderData);

        if (shiprocketResult.success && shiprocketResult.orderId) {
          updateData.shiprocketOrderId = String(shiprocketResult.orderId);
          console.log("Shiprocket order created successfully. Order ID:", shiprocketResult.orderId);
        } else {
          console.log("Shiprocket order creation failed:", shiprocketResult.message);
        }
      } catch (error) {
        console.error("Error in Shiprocket integration:", error);
      }
    }
    
    // Manual trackerId override
    if (trackerId) {
      updateData.trackerId = trackerId;
    }

    await appointment.update(updateData);

    return res.status(200).json({
      status: 1,
      message: "Shipping status updated successfully",
      data: appointment
    });
  } catch (error) {
    console.error("Error updating shipping status:", error);
    return res.status(500).json({
      status: 0,
      message: "Internal server error",
      error: error.message
    });
  }
};