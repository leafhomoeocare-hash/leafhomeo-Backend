const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { User, Doctor, Patient, Appointment, Payment } = require("../models");
const { Op } = require("sequelize");
const nodemailer = require("nodemailer");
const crypto = require("crypto");
const sequelize = require("../config/database");
const JWT_SECRET = process.env.JWT_SECRET;
const Sequelize = require("sequelize");
const Notification = require("../models/Notification");
const twilioConfig = require("../config/twilio");
const emailOtpService = require("../services/emailOtp.service");




exports.register = async (req, res, next) => {
  try {
    const { name, email, mobile, password, otp, termsAccepted, phoneVerified, emailVerified, isEmailVerified } = req.body;

    // Validation
    if (!name || !email || !mobile || !password || termsAccepted === undefined) {
      return res.status(400).json({
        status: 0,
        message: "All fields are required including terms acceptance",
      });
    }

    // Check if terms were accepted
    if (!termsAccepted) {
      return res.status(400).json({
        status: 0,
        message: "You must accept the terms and conditions to register",
      });
    }

    // Phone verification is done later during complete-profile flow

    // Format phone number to E.164 format for database
    let formattedMobile = mobile;
    if (!mobile.startsWith('+')) {
      formattedMobile = '+91' + mobile.replace(/\D/g, '');
    }

    // Check existing user by email or mobile (check both formats)
    const existingUser = await User.findOne({
      where: {
        [Op.or]: [
          { email },
          { mobile: formattedMobile },
          { mobile: mobile }
        ],
        isDeleted: false,
      },
    });

    if (existingUser) {
      return res.status(400).json({
        status: 0,
        message:
          existingUser.email === email
            ? "Email already registered"
            : "Mobile already registered",
      });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Check if email was pre-verified in session or passed from frontend
    const preVerified = await emailOtpService.isEmailVerified(email);
    const verifiedEmailStatus = Boolean(isEmailVerified || emailVerified || preVerified);

    // Create User with formatted mobile number
    const user = await User.create({
      name,
      email,
      mobile: formattedMobile, // Store formatted number
      password: hashedPassword,
      role: "patient",
      isPhoneVerified: false,
      isEmailVerified: verifiedEmailStatus,
      termsAccepted: true,
    });

    // Consume pre-verification token if any
    if (preVerified) {
      await emailOtpService.consumeEmailVerification(email);
    }

    // Create Patient Profile
    const patient = await Patient.create({
      userId: user.id,
    });

    return res.status(201).json({
      status: 1,
      message: "Patient registered successfully",
      data: {
        id: user.id,
        name: user.name,
        email: user.email,
        mobile: user.mobile,
        role: user.role,
        patientId: patient.id,
        IsCompleteProfile: patient.IsCompleteProfile,
        isPhoneVerified: user.isPhoneVerified,
        isEmailVerified: user.isEmailVerified,
        termsAccepted: user.termsAccepted,
      },
    });
  } catch (error) {
    console.error("Register Error:", error);

    // Handle DB unique constraint errors
    if (error.name === "SequelizeUniqueConstraintError") {
      return res.status(400).json({
        status: 0,
        message: error.errors[0].message,
      });
    }

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};


exports.login = async (req, res) => {
  try {
    const { email, password } = req.body;
    console.log(req.body, "boDY");


    if (!email || !password) {
      return res.status(400).json({
        status: 0,
        message: "Email and password are required",
      });
    }

    // First check if user exists (including deleted ones)
    const userWithDeleted = await User.findOne({
      where: { email },
    });

    // If user exists but is deleted, show banned message
    if (userWithDeleted && userWithDeleted.isDeleted) {
      return res.status(403).json({
        status: 0,
        message: "Your account has been banned by admin",
      });
    }

    const user = await User.findOne({
      where: {
        email,
        isDeleted: false,
      },
      include: [
        {
          model: Patient,
          as: "patientProfile",
          where: {
            isDeleted: false,
          },
          required: false,
        },
        {
          model: Doctor,
          as: "doctorProfile",
          where: {
            isDeleted: false,
          },
          required: false,
        },
      ],
    });

    if (!user) {
      return res.status(400).json({
        status: 0,
        message: "Invalid email or password",
      });
    }

    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      return res.status(400).json({
        status: 0,
        message: "Invalid email or password",
      });
    }

    const token = jwt.sign(
      {
        id: user.id,
        role: user.role,
      },
      process.env.JWT_SECRET,
      {
        expiresIn: "1h",
      }
    );

    const userData = {
      id: user.id,
      name: user.name,
      email: user.email,
      mobile: user.mobile,
      role: user.role,
      token,
    };

    // Add IsCompleteProfile for patients
    if (user.role === "patient" && user.patientProfile) {
      userData.IsCompleteProfile = user.patientProfile.IsCompleteProfile;
      userData.patientId = user.patientProfile.id;
    }

    return res.status(200).json({
      status: 1,
      message: "Login successful",
      data: userData,
    });

  } catch (error) {
    console.error("Login Error:", error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};
exports.GetUser = async (req, res) => {
  try {
    const userId = req.user.id;

    const user = await User.findByPk(userId, {
      where: {
        isDeleted: false,
      },
      attributes: {
        exclude: [
          "password",
          "resetPasswordToken",
          "resetPasswordExpires",
        ],
      },
      include: [
        {
          model: Patient,
          as: "patientProfile",
          where: {
            isDeleted: false,
          },
          required: false,
        },
        {
          model: Doctor,
          as: "doctorProfile",
          where: {
            isDeleted: false,
          },
          required: false,
        },
      ],
    });

    if (!user) {
      return res.status(404).json({
        status: 0,
        message: "User not found",
      });
    }

    const userData = user.toJSON();

    let data = {
      id: userData.id,
      name: userData.name,
      email: userData.email,
      mobile: userData.mobile,
      role: userData.role,
      image: userData.image,
      isEmailVerified: userData.isEmailVerified,
      isPhoneVerified: userData.isPhoneVerified,
    };

    // Only include relevant profile based on user role
    if (user.role === "patient" && userData.patientProfile) {
      data = {
        ...data,
        ...userData.patientProfile,
        IsCompleteProfile: userData.patientProfile.IsCompleteProfile,
      };
    } else if (user.role === "doctor" && userData.doctorProfile) {
      data = {
        ...data,
        ...userData.doctorProfile,
      };
    }

    return res.status(200).json({
      status: 1,
      message: "User retrieved successfully",
      data,
    });

  } catch (error) {
    console.error("GetUser Error:", error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};
exports.ChangePassword = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { oldPassword, newPassword } = req.body;

    console.log("BODY:", req.body);

    // 1. Validation check
    if (!oldPassword || !newPassword) {
      return res.status(400).json({
        status: 0,
        message: "Old password and new password are required",
      });
    }

    // 2. User existence check
    const user = await User.findByPk(userId);
    if (!user) {
      return res.status(404).json({
        status: 0,
        message: "User not found",
      });
    }

    // 3. Password match check
    const isMatch = await bcrypt.compare(oldPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({
        status: 0,
        message: "Old password is incorrect",
      });
    }

    // 4. Hash and update
    const hashedNewPassword = await bcrypt.hash(newPassword, 10);
    await user.update({ password: hashedNewPassword });

    return res.status(200).json({
      status: 1,
      message: "Password changed successfully",
    });

  } catch (error) {
    console.error("ChangePassword Error:", error);
    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.UpdateProfile = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const userId = req.user.id;
    const {
      name,
      email,
      mobile,
      gender,
      dob,
      houseNumber,
      addressLine1,
      addressLine2,
      landmark,
      city,
      state,
      pincode,
      country,
    } = req.body;
    const image = req.file ? req.file.path : null;

    if (!name) {
      await transaction.rollback();
      return res.status(400).json({
        status: 0,
        message: "Name is required",
      });
    }

    // All profile fields are mandatory
    const missingFields = [
      ["gender", gender], ["date of birth", dob], ["house number", houseNumber],
      ["address line 1", addressLine1], ["address line 2", addressLine2],
      ["landmark", landmark], ["city", city], ["state", state],
      ["pincode", pincode], ["country", country],
    ].filter(([, v]) => !v || !String(v).trim()).map(([k]) => k);

    if (missingFields.length) {
      await transaction.rollback();
      return res.status(400).json({
        status: 0,
        message: `Please fill all required fields: ${missingFields.join(", ")}`,
      });
    }

    const user = await User.findByPk(userId, {
      where: { isDeleted: false },
      transaction
    });
    const patient = await Patient.findOne({
      where: {
        userId,
        isDeleted: false,
      },
      transaction,
    });

    if (!user) {
      await transaction.rollback();
      return res.status(404).json({
        status: 0,
        message: "User not found",
      });
    }

    // Disallow modifying email or mobile directly through update-profile
    if (email && email.trim().toLowerCase() !== user.email.toLowerCase()) {
      await transaction.rollback();
      return res.status(400).json({
        status: 0,
        message: "Email cannot be changed directly. Please use the Change Email verification option.",
      });
    }

    if (
      mobile &&
      mobile.trim() !== user.mobile &&
      mobile.trim() !== user.mobile.replace(/^\+91/, "") &&
      "+91" + mobile.replace(/\D/g, "") !== user.mobile
    ) {
      await transaction.rollback();
      return res.status(400).json({
        status: 0,
        message: "Mobile number cannot be changed directly. Please use the Change Mobile Number verification option.",
      });
    }

    // Update User (preserve verified email and mobile)
    await user.update(
      {
        name,
        ...(image && { image }),
      },
      { transaction }
    );

    // Update Patient if exists
    if (patient) {
      await patient.update(
        {
          ...(gender !== undefined && { gender }),
          ...(dob !== undefined && { dob }),
          ...(houseNumber !== undefined && { houseNumber }),
          ...(addressLine1 !== undefined && { addressLine1 }),
          ...(addressLine2 !== undefined && { addressLine2 }),
          ...(landmark !== undefined && { landmark }),
          ...(city !== undefined && { city }),
          ...(state !== undefined && { state }),
          ...(pincode !== undefined && { pincode }),
          ...(country !== undefined && { country }),
          // Mark profile as complete if required fields are filled
          ...(gender && dob && addressLine1 && city && state && pincode && country
            ? { IsCompleteProfile: true }
            : {}),
        },
        { transaction }
      );
    }

    await transaction.commit();

    return res.status(200).json({
      status: 1,
      message: "Profile updated successfully",
      data: {
        id: user.id,
        name: user.name,
        email: user.email,
        mobile: user.mobile,
        role: user.role,
        isEmailVerified: user.isEmailVerified,
        isPhoneVerified: user.isPhoneVerified,
        IsCompleteProfile: patient?.IsCompleteProfile || false,
      },
    });
  } catch (error) {
    await transaction.rollback();
    console.error("UpdateProfile Error:", error);
    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};
exports.CompleteProfile = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const userId = req.user.id;
    console.log(userId, "userId");
    const image = req.file ? req.file.path : null;
    const {
      name,
      gender,
      dob,
      houseNumber,
      addressLine1,
      addressLine2,
      landmark,
      city,
      state,
      pincode,
      country,
    } = req.body;

    // All profile fields are mandatory
    const missingFields = [
      ["gender", gender], ["date of birth", dob], ["house number", houseNumber],
      ["address line 1", addressLine1], ["address line 2", addressLine2],
      ["landmark", landmark], ["city", city], ["state", state],
      ["pincode", pincode], ["country", country],
    ].filter(([, v]) => !v || !String(v).trim()).map(([k]) => k);

    if (missingFields.length) {
      await transaction.rollback();
      return res.status(400).json({
        status: 0,
        message: `Please fill all required fields: ${missingFields.join(", ")}`,
      });
    }

    const user = await User.findByPk(userId, {
      where: { isDeleted: false },
      transaction
    });
    console.log("User found:", !!user);

    let patient = await Patient.findOne({
      where: {
        userId,
        isDeleted: false,
      },
      transaction,
    });
    console.log("Patient found:", !!patient);

    // Create Patient if not exists
    if (!patient) {
      console.log("Creating Patient record for user:", userId);
      patient = await Patient.create({
        userId,
      }, { transaction });
    }

    if (!user) {
      await transaction.rollback();
      return res.status(404).json({
        status: 0,
        message: "User not found",
      });
    }

    // Update User
    await user.update(
      {
        name,
        ...(image && { image }),
      },
      { transaction }
    );

    // Update Patient
    await patient.update(
      {
        gender,
        dob,
        houseNumber,
        addressLine1,
        addressLine2,
        landmark,
        city,
        state,
        pincode,
        country,
        IsCompleteProfile: true,
      },
      { transaction }
    );

    await transaction.commit();

    return res.status(200).json({
      status: 1,
      message: "Profile completed successfully",
    });
  } catch (error) {
    await transaction.rollback();
    console.error(error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
      error: error.message,
    });
  }
};


exports.ForgetPassword = async (req, res) => {
  try {
    const { email } = req.body;

    const user = await User.findOne({
      where: {
        email,
        isDeleted: false,
      }
    });

    if (!user) {
      return res.status(404).json({
        status: 0,
        message: "User not found"
      });
    }

    const otp = crypto.randomInt(100000, 999999).toString();

    const expiry = new Date(
      Date.now() + 10 * 60 * 1000
    );

    await user.update({
      resetPasswordToken: otp,
      resetPasswordExpires: expiry
    });

    const transporter = nodemailer.createTransport({
      service: "gmail",
      auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
      }
    });
    console.log(transporter, "EMAIL PASS")

    const mailOptions = {
      from: process.env.EMAIL_USER,
      to: email,
      subject: "Password Reset OTP - Leaf Homeo",
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <div style="background: linear-gradient(135deg, #64a281 0%, #145656 100%); padding: 40px 30px; text-align: center; border-radius: 12px 12px 0 0;">
            <img src="https://your-domain.com/Leaf-LOGO-Kit/PNG/App%20icon/final%20leaf%20logo_App%20icon.png" alt="Leaf Homeo Care Logo" style="width: 80px; height: 80px; margin-bottom: 15px; border-radius: 16px; background: white; padding: 10px;" />
            <h1 style="color: white; margin: 0; font-size: 28px; font-weight: bold;">Leaf Homeo Care</h1>
            <p style="color: rgba(255,255,255,0.9); margin: 8px 0 0 0; font-size: 14px;">Natural Healing, Personalized Care</p>
          </div>
          <div style="background: #f9fafb; padding: 30px; border-radius: 0 0 12px 12px; border: 1px solid #e5e7eb; border-top: none;">
            <h2 style="color: #145656; margin-top: 0; font-size: 22px; font-weight: bold;">Password Reset OTP</h2>
            <p style="color: #374151; line-height: 1.6; font-size: 15px;">Your OTP for password reset is:</p>
            <div style="background: linear-gradient(135deg, #64a281 0%, #528f6e 100%); color: white; padding: 25px; border-radius: 8px; text-align: center; margin: 25px 0; font-size: 32px; font-weight: bold; letter-spacing: 4px;">
              ${otp}
            </div>
            <p style="color: #374151; line-height: 1.6; font-size: 15px;">This code is valid for 10 minutes.</p>
            <p style="color: #6b7280; margin-bottom: 0; font-size: 14px;">If you didn't request this, please ignore this email.</p>
          </div>
        </div>
      `
    };

    await transporter.sendMail(mailOptions);

    return res.status(200).json({
      status: 1,
      message: "OTP sent successfully"
    });

  } catch (err) {
    console.error("Email Sending Error:", err);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong"
    });
  }
};

exports.VerifyOTP = async (req, res) => {
  try {

    const { email, otp } = req.body;

    const user = await User.findOne({
      where: {
        email,
        isDeleted: false,
      }
    });

    if (!user) {
      return res.status(404).json({
        status: 0,
        message: "User not found"
      });
    }

    if (
      user.resetPasswordToken !== otp
    ) {
      return res.status(400).json({
        status: 0,
        message: "Invalid OTP"
      });
    }

    if (
      new Date() >
      user.resetPasswordExpires
    ) {
      return res.status(400).json({
        status: 0,
        message: "OTP expired"
      });
    }

    return res.status(200).json({
      status: 1,
      message: "OTP verified successfully"
    });

  } catch (err) {

    console.log(err);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong"
    });

  }
};
exports.ResetPassword = async (req, res) => {
  try {
    const { email, otp, password } = req.body;

    if (!email || !otp || !password) {
      return res.status(400).json({
        status: 0,
        message: "All fields are required",
      });
    }

    const user = await User.findOne({
      where: {
        email,
        isDeleted: false,
      },
    });

    if (!user) {
      return res.status(404).json({
        status: 0,
        message: "User not found",
      });
    }

    if (user.resetPasswordToken !== otp) {
      return res.status(400).json({
        status: 0,
        message: "Invalid OTP",
      });
    }

    if (new Date() > user.resetPasswordExpires) {
      return res.status(400).json({
        status: 0,
        message: "OTP has expired",
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    await user.update({
      password: hashedPassword,
      resetPasswordToken: null,
      resetPasswordExpires: null,
    });

    return res.status(200).json({
      status: 1,
      message: "Password reset successfully",
    });

  } catch (error) {
    console.error(error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.SetupPassword = async (req, res) => {
  try {
    const { token, email, password } = req.body;

    if (!token || !email || !password) {
      return res.status(400).json({
        status: 0,
        message: "All fields are required",
      });
    }

    const user = await User.findOne({
      where: {
        email,
        isDeleted: false,
      },
    });

    if (!user) {
      return res.status(404).json({
        status: 0,
        message: "User not found",
      });
    }

    if (user.resetPasswordToken !== token) {
      return res.status(400).json({
        status: 0,
        message: "Invalid or expired token",
      });
    }

    if (new Date() > user.resetPasswordExpires) {
      return res.status(400).json({
        status: 0,
        message: "Token has expired",
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    await user.update({
      password: hashedPassword,
      resetPasswordToken: null,
      resetPasswordExpires: null,
      isPasswordSet: true,
    });

    return res.status(200).json({
      status: 1,
      message: "Password set successfully",
    });

  } catch (error) {
    console.error(error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.NotificationList = async (req, res) => {
  try {
    const userId = req.user.id;

    console.log("🔔 Fetching notifications for user:", userId);

    // Disable caching
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    // Get all notifications (don't mark as read automatically)
    const notifications = await Notification.findAll({
      where: {
        userId,
      },
      order: [["createdAt", "DESC"]],
    });

    console.log("📬 Total notifications:", notifications.length);
    console.log("📊 Unread notifications:", notifications.filter(n => !n.isRead).length);

    return res.status(200).json({
      status: 1,
      message: "Notifications retrieved successfully",
      data: notifications,
    });
  } catch (error) {
    console.error("❌ Error in NotificationList:", error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.DeleteNotification = async (req, res) => {
  try {
    const { notificationId } = req.params;
    const userId = req.user.id;

    // Delete notification if it belongs to the user
    const deleted = await Notification.destroy({
      where: {
        id: notificationId,
        userId,
      },
    });

    if (deleted === 0) {
      return res.status(404).json({
        status: 0,
        message: "Notification not found or doesn't belong to user",
      });
    }

    return res.status(200).json({
      status: 1,
      message: "Notification deleted successfully",
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.MarkNotificationAsRead = async (req, res) => {
  try {
    const { notificationId } = req.params;
    const userId = req.user.id;

    // Mark notification as read if it belongs to the user
    const updated = await Notification.update(
      { isRead: true },
      {
        where: {
          id: notificationId,
          userId,
        },
      }
    );

    if (updated[0] === 0) {
      return res.status(404).json({
        status: 0,
        message: "Notification not found or doesn't belong to user",
      });
    }

    return res.status(200).json({
      status: 1,
      message: "Notification marked as read successfully",
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.MarkAllNotificationsAsRead = async (req, res) => {
  try {
    const userId = req.user.id;

    // Mark all notifications as read for the user
    const updated = await Notification.update(
      { isRead: true },
      {
        where: {
          userId,
          isRead: false,
        },
      }
    );

    return res.status(200).json({
      status: 1,
      message: "All notifications marked as read successfully",
      data: {
        updatedCount: updated[0],
      },
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.TruncateNotifications = async (req, res) => {
  try {
    const userId = req.user.id;

    // Delete all notifications for the user
    const deleted = await Notification.destroy({
      where: {
        userId,
      },
    });

    return res.status(200).json({
      status: 1,
      message: "All notifications deleted successfully",
      deletedCount: deleted,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.DeleteUser = async (req, res) => {
  try {
    const userId = req.user.id;

    const user = await User.findByPk(userId, {
      where: {
        isDeleted: false,
      },
    });

    if (!user) {
      return res.status(404).json({
        status: 0,
        message: "User not found",
      });
    }

    // Doctor
    if (user.role === "doctor") {
      const doctor = await Doctor.findOne({
        where: {
          userId,
          isDeleted: false,
        },
      });

      if (doctor) {
        // Soft delete doctor
        await doctor.update({
          isDeleted: true,
          deletedAt: new Date(),
        });
      }
    }

    // Patient
    if (user.role === "patient") {
      const patient = await Patient.findOne({
        where: {
          userId,
          isDeleted: false,
        },
      });

      if (patient) {
        // Soft delete patient
        await patient.update({
          isDeleted: true,
          deletedAt: new Date(),
        });
      }
    }

    // Soft delete user
    await user.update({
      isDeleted: true,
      deletedAt: new Date(),
    });

    return res.status(200).json({
      status: 1,
      message: "User deleted successfully",
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.UpdateFcmToken = async (req, res) => {
  try {
    const userId = req.user.id;
    const { fcmToken } = req.body;

    if (!fcmToken) {
      return res.status(400).json({
        status: 0,
        message: "FCM token is required",
      });
    }

    const user = await User.findByPk(userId);

    if (!user) {
      return res.status(404).json({
        status: 0,
        message: "User not found",
      });
    }

    await user.update({ fcmToken });

    return res.status(200).json({
      status: 1,
      message: "FCM token updated successfully",
    });
  } catch (error) {
    console.error("UpdateFcmToken Error:", error);
    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.SendPhoneOTP = async (req, res) => {
  try {
    const { mobile } = req.body;

    if (!mobile) {
      return res.status(400).json({
        status: 0,
        message: "Mobile number is required",
      });
    }

    // Format phone number to E.164 format
    let formattedMobile = mobile;
    if (!mobile.startsWith('+')) {
      // Assuming Indian numbers if no country code provided
      formattedMobile = '+91' + mobile.replace(/\D/g, ''); // Remove non-digits and add +91
    }

    // Check optional authenticated user
    let currentUserId = null;
    if (req.headers.authorization) {
      try {
        const authHeader = req.headers.authorization;
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded && decoded.id) {
          currentUserId = decoded.id;
        }
      } catch (e) {
        // optional auth, proceed if invalid
      }
    }

    // Check if mobile already exists for ANOTHER user
    const existingUser = await User.findOne({
      where: {
        [Op.or]: [
          { mobile: formattedMobile },
          { mobile: mobile }
        ],
        isDeleted: false,
        ...(currentUserId ? { id: { [Op.ne]: currentUserId } } : {}),
      },
    });

    if (existingUser) {
      return res.status(400).json({
        status: 0,
        message: "Mobile number already registered",
      });
    }

    // Send OTP using Twilio Verify or fallback
    try {
      const verification = await twilioConfig.sendOTP(formattedMobile);

      return res.status(200).json({
        status: 1,
        message: "OTP sent successfully",
        data: {
          status: verification.status,
          to: verification.to,
          formattedMobile: formattedMobile, // Send formatted number back to frontend
        },
      });
    } catch (twilioError) {
      console.error("Twilio Verify Error:", twilioError);
      return res.status(500).json({
        status: 0,
        message: "Failed to send OTP. Please try again.",
        error: twilioError.message,
      });
    }
  } catch (error) {
    console.error("SendPhoneOTP Error:", error);
    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.VerifyPhoneOTP = async (req, res) => {
  try {
    const { mobile, otp } = req.body;

    if (!mobile || !otp) {
      return res.status(400).json({
        status: 0,
        message: "Mobile number and OTP are required",
      });
    }

    // Format phone number to E.164 format
    let formattedMobile = mobile;
    if (!mobile.startsWith('+')) {
      formattedMobile = '+91' + mobile.replace(/\D/g, '');
    }

    // Verify OTP using Twilio Verify or fallback
    try {
      const verificationCheck = await twilioConfig.verifyOTP(formattedMobile, otp);

      // Handle both Twilio response and fallback response
      const isValid = verificationCheck.status === 'approved' || verificationCheck.valid === true;

      if (isValid) {
        // Persist verified mobile on the logged-in user (mobile app calls this endpoint)
        if (req.user && req.user.id) {
          const existingMobileUser = await User.findOne({
            where: {
              [Op.or]: [{ mobile: formattedMobile }, { mobile: mobile.trim() }],
              id: { [Op.ne]: req.user.id },
              isDeleted: false,
            },
          });

          if (!existingMobileUser) {
            const user = await User.findByPk(req.user.id);
            if (user && !user.isDeleted) {
              await user.update({
                mobile: formattedMobile,
                isPhoneVerified: true,
              });
            }
          }
        }

        return res.status(200).json({
          status: 1,
          message: "Phone number verified successfully",
          data: {
            isVerified: true,
            status: verificationCheck.status,
            formattedMobile: formattedMobile,
          },
        });
      } else {
        return res.status(400).json({
          status: 0,
          message: "Invalid OTP or verification failed",
          data: {
            status: verificationCheck.status,
          },
        });
      }
    } catch (twilioError) {
      console.error("Twilio Verify Check Error:", twilioError);
      return res.status(500).json({
        status: 0,
        message: "OTP verification failed. Please try again.",
        error: twilioError.message,
      });
    }
  } catch (error) {
    console.error("VerifyPhoneOTP Error:", error);
    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

exports.GetTermsConditions = async (req, res) => {
  try {
    const TermsConditions = require("../models/termsconditions");

    const terms = await TermsConditions.findOne({
      order: [["createdAt", "DESC"]],
    });

    if (!terms) {
      return res.status(404).json({
        status: 0,
        message: "Terms and conditions not found",
      });
    }

    return res.status(200).json({
      status: 1,
      message: "Terms and conditions retrieved successfully",
      data: terms,
    });
  } catch (error) {
    console.error("GetTermsConditions Error:", error);
    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

/**
 * 1. Send Email OTP (Two API Approach)
 * Generates OTP, stores in Redis/Memory with expiration & rate limits, sends via Nodemailer
 * Does NOT return OTP in response body
 */
exports.SendEmailOTP = async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        status: 0,
        message: "Email is required",
      });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({
        status: 0,
        message: "Invalid email address format",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();

    // Check optional authenticated user
    let currentUserId = null;
    if (req.headers.authorization) {
      try {
        const authHeader = req.headers.authorization;
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded && decoded.id) {
          currentUserId = decoded.id;
        }
      } catch (e) {
        // optional auth, proceed if invalid
      }
    }

    // Check if email already registered to ANOTHER user
    const existingUser = await User.findOne({
      where: {
        email: normalizedEmail,
        isDeleted: false,
        ...(currentUserId ? { id: { [Op.ne]: currentUserId } } : {}),
      },
    });

    if (existingUser) {
      return res.status(400).json({
        status: 0,
        message: "Email already registered",
      });
    }

    // Send OTP via emailOtpService
    try {
      await emailOtpService.sendOTP(normalizedEmail);

      return res.status(200).json({
        status: 1,
        message: "OTP sent successfully",
      });
    } catch (sendError) {
      console.error("SendEmailOTP Service Error:", sendError);
      const statusCode = sendError.statusCode || 500;
      return res.status(statusCode).json({
        status: 0,
        message: sendError.message || "Failed to send OTP email. Please try again.",
      });
    }
  } catch (error) {
    console.error("SendEmailOTP Error:", error);
    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

/**
 * 2. Verify Email OTP (Two API Approach)
 * Verifies submitted OTP against Redis/Memory store
 * Handles valid, invalid, expired, and brute-force protection
 */
exports.VerifyEmailOTP = async (req, res) => {
  try {
    const { email, otp } = req.body;

    if (!email || !otp) {
      return res.status(400).json({
        status: 0,
        message: "Email and OTP are required",
      });
    }

    const result = await emailOtpService.verifyOTP(email, otp);

    if (result.status === "approved") {
      return res.status(200).json({
        status: 1,
        message: "Email verified successfully",
      });
    } else if (result.status === "expired") {
      return res.status(400).json({
        status: 0,
        message: "OTP has expired. Please request a new OTP.",
      });
    } else if (result.status === "too_many_attempts") {
      return res.status(429).json({
        status: 0,
        message: "Too many failed attempts. Please request a new OTP.",
      });
    } else {
      // result.status === 'denied'
      return res.status(400).json({
        status: 0,
        message: "Invalid OTP",
      });
    }
  } catch (error) {
    console.error("VerifyEmailOTP Error:", error);
    return res.status(500).json({
      status: 0,
      message: "Something went wrong",
    });
  }
};

/**
 * Update Email with OTP verification (authenticated)
 */
exports.UpdateEmail = async (req, res) => {
  try {
    const userId = req.user.id;
    const { email, otp } = req.body;

    if (!email || !otp) {
      return res.status(400).json({
        status: 0,
        message: "Email and OTP are required",
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(normalizedEmail)) {
      return res.status(400).json({
        status: 0,
        message: "Invalid email address format",
      });
    }

    // Check if email is already used by another user
    const existingUser = await User.findOne({
      where: {
        email: normalizedEmail,
        id: { [Op.ne]: userId },
        isDeleted: false,
      },
    });

    if (existingUser) {
      return res.status(400).json({
        status: 0,
        message: "Email is already registered with another account",
      });
    }

    // Verify OTP using emailOtpService
    const result = await emailOtpService.verifyOTP(normalizedEmail, otp);

    if (result.status !== "approved") {
      let message = "Invalid OTP";
      if (result.status === "expired") {
        message = "OTP has expired. Please request a new OTP.";
      } else if (result.status === "too_many_attempts") {
        message = "Too many failed attempts. Please request a new OTP.";
      }
      return res.status(400).json({
        status: 0,
        message,
      });
    }

    // Find and update user in database
    const user = await User.findByPk(userId);
    if (!user || user.isDeleted) {
      return res.status(404).json({
        status: 0,
        message: "User not found",
      });
    }

    await user.update({
      email: normalizedEmail,
      isEmailVerified: true,
    });

    await emailOtpService.consumeEmailVerification(normalizedEmail);

    return res.status(200).json({
      status: 1,
      message: "Email verified and updated successfully",
      data: {
        id: user.id,
        email: user.email,
        isEmailVerified: user.isEmailVerified,
      },
    });
  } catch (error) {
    console.error("UpdateEmail Error:", error);
    return res.status(500).json({
      status: 0,
      message: "Something went wrong while updating email",
    });
  }
};

/**
 * Update Mobile Number with OTP verification (authenticated)
 */
exports.UpdateMobile = async (req, res) => {
  try {
    const userId = req.user.id;
    const { mobile, otp } = req.body;

    if (!mobile || !otp) {
      return res.status(400).json({
        status: 0,
        message: "Mobile number and OTP are required",
      });
    }

    // Format phone number to E.164
    let formattedMobile = mobile.trim();
    if (!formattedMobile.startsWith("+")) {
      formattedMobile = "+91" + formattedMobile.replace(/\D/g, "");
    }

    // Check if mobile is already used by another user
    const existingUser = await User.findOne({
      where: {
        [Op.or]: [
          { mobile: formattedMobile },
          { mobile: mobile.trim() }
        ],
        id: { [Op.ne]: userId },
        isDeleted: false,
      },
    });

    if (existingUser) {
      return res.status(400).json({
        status: 0,
        message: "Mobile number is already registered with another account",
      });
    }

    // Verify OTP using Twilio Verify or fallback
    const verificationCheck = await twilioConfig.verifyOTP(formattedMobile, otp);
    const isValid = verificationCheck.status === "approved" || verificationCheck.valid === true;

    if (!isValid) {
      return res.status(400).json({
        status: 0,
        message: "Invalid OTP or verification failed",
      });
    }

    // Find and update user in database
    const user = await User.findByPk(userId);
    if (!user || user.isDeleted) {
      return res.status(404).json({
        status: 0,
        message: "User not found",
      });
    }

    await user.update({
      mobile: formattedMobile,
      isPhoneVerified: true,
    });

    return res.status(200).json({
      status: 1,
      message: "Mobile number verified and updated successfully",
      data: {
        id: user.id,
        mobile: user.mobile,
        isPhoneVerified: user.isPhoneVerified,
      },
    });
  } catch (error) {
    console.error("UpdateMobile Error:", error);
    return res.status(500).json({
      status: 0,
      message: "Something went wrong while updating mobile number",
    });
  }
};
