import { UploadApiResponse } from "cloudinary";
import { prisma } from "../../lib/prisma"
import { IApproveDoctor, IDoctor, IDoctorEmailVerify, IUpdateDoctorPayload } from "./doctor.interface"
import { cloudinary } from "../../lib/cloudinary";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import config from "../../config";
import { DoctorVerificationStatus, Role, ScheduleStatus } from "../../../generated/prisma/enums";
import { redisClient } from "../../lib/redis";
import sendEmail from "../../utils/sendEmail";
import { RequestUser } from "../../middleware/checkAuth";
import { IQuery } from "../../interface";
import { DoctorWhereInput } from "../../../generated/prisma/models";
import { AppError } from "../../utils/AppError";
import httpStatus from "http-status";
import { addDays, startOfDay } from "date-fns";
import generateRandomPassword from "../../utils/randomPassword";


const applyingAsDoctor = async (payload: IDoctor, resumeFile: Express.Multer.File, additionalFiles: Express.Multer.File[]) => {
    const userAlreadyExist = await prisma.user.findUnique({
        where: {
            email: payload?.user.email,

        }
    })

    console.log(payload)

    if (userAlreadyExist) {
        throw new AppError(409, "User already exists with this email.");
    }

    if (userAlreadyExist) {
        throw new AppError(409, "User already exists with this email.");
    }

    const licenseAlreadyExist = await prisma.user.findFirst({
        where: {
            doctor: {
                is: {
                    licenseNumber: payload?.doctor.licenseNumber,
                },
            }
        },
    });

    if (licenseAlreadyExist) {
        throw new AppError(
            409,
            "A doctor already exists with this license number."
        );
    }

    const resumeUploadResult = await new Promise<UploadApiResponse>((resolve, reject) => {
        cloudinary.uploader.upload_stream({ resource_type: "auto" },
            async (error, result) => {
                if (error) {
                    return reject(error)
                }

                if (!result) {
                    return reject(new AppError(502, "No Result form Cloudanry"))
                }

                resolve(result)
            }
        ).end(resumeFile.buffer)
    })
    const additionalFilesUploadResult = await Promise.all(additionalFiles.map(file => {
        return new Promise<UploadApiResponse>((resolve, reject) => {
            cloudinary.uploader.upload_stream({ resource_type: "auto" },
                async (error, result) => {
                    if (error) {
                        return reject(error)
                    }

                    if (!result) {
                        return reject(new AppError(502, "No Result form Cloudanry"))
                    }

                    resolve(result)
                }
            ).end(file.buffer)
        })
    }))


    const doctorResult = await prisma.user.create({
        data: {
            name: payload.user.name,
            email: payload.user.email,
            role: Role.DOCTOR,
            doctor: {
                create: {
                    name: payload.user.name,
                    email: payload.user.email,

                    experinenceYears: Number(payload.doctor.experinenceYears),
                    licenseNumber: payload.doctor.licenseNumber,
                    qualification: payload.doctor.qualification,
                    specialization: payload.doctor.specialization,

                    resume: resumeUploadResult.secure_url,
                    resumePublicId: resumeUploadResult.public_id,

                    additionalFiles: additionalFilesUploadResult.map((file) => ({
                        url: file.secure_url,
                        publicId: file.public_id,
                    })),
                },
            },
        },
        include: {
            doctor: true
        },
        omit: {
            password: true
        }
    });

    const otpKey = `doctor-email-verified-otp:${payload.user.email}`;
    const otpValue = crypto.randomInt(100000, 1000000).toString();

    const expirationSeconds = 24 * 60 * 60

    await redisClient.set(otpKey, otpValue, {
        expiration: {
            type: "EX",
            value: expirationSeconds
        }
    })

    await sendEmail({
        to: payload.user.email,
        subject: "Verify Your Healthcare System Email Address",
        template: "email-verification",
        data: {
            otpValue,
        }
    });

    return doctorResult;

}

const verifiDoctorEmail = async (payload: IDoctorEmailVerify) => {
    const otp = payload.otp;
    const email = payload.email.trim().toLowerCase();

    const existingUser = await prisma.user.findUnique({
        where: {
            email: email,
            role: Role.DOCTOR
        }
    })

    if (!existingUser) {
        throw new AppError(404, "Doctor Application Not Found. Please Apply Again.")
    }

    if (existingUser.emailVerified) {
        throw new AppError(400, "Email Already Verified")
    }

    const otpKey = `doctor-email-verified-otp:${email}`;
    const redisOtp = await redisClient.get(otpKey);

    if (!redisOtp) {
        throw new AppError(400, 'OTP Expired. Your Application Window Has Closed, Please Apply Again.')
    }
    if (redisOtp !== otp) {
        throw new AppError(400, 'OTP Does Not Match')
    }

    await redisClient.del(otpKey);

    const verifiedUser = await prisma.user.update({
        where: { id: existingUser.id },
        data: { emailVerified: true },
        omit: { password: true },
        include: { doctor: true },
    });

    return verifiedUser
}

const approvedDoctor = async (payload: IApproveDoctor, reviewer: RequestUser) => {

    const { doctorId, verificationStatus, rejectionReason } = payload;

    const doctor = await prisma.doctor.findUnique({
        where: {
            id: doctorId,
        },
        include: {
            user: true
        }
    });

    if (!doctor) {
        throw new AppError(404, "Doctor not found.");
    }

    if (doctor.isDeleted || doctor.user.isDeleted) {
        throw new AppError(404, "Doctor Has been Deleted.");
    }
    if (!doctor.user.emailVerified) {
        throw new AppError(400, "Doctor email has not been verified.");
    }

    if (doctor.verificationStatus === "APPROVED") {
        throw new AppError(400, "Doctor is already approved. Application Cannot Reviwed");
    }

    if (doctor.verificationStatus !== DoctorVerificationStatus.PENDING) {
        throw new AppError(
            400,
            `Doctor application has Already Been ${String(doctor.verificationStatus).toLowerCase()}.`
        );
    }

    if (verificationStatus === DoctorVerificationStatus.REJECT && !rejectionReason) {
        throw new AppError(400, "Rejection reason is required when rejecting a doctor application.");
    }

    const normalizedVerificationStatus = verificationStatus as DoctorVerificationStatus;

    const isApproved = normalizedVerificationStatus === DoctorVerificationStatus.APPROVED;

    const randomDoctorPassword = isApproved ? generateRandomPassword() : undefined;

    if (config.node_env === "development" && randomDoctorPassword) {
        console.log(`Generated random password for doctor ${doctor.user.email}: ${randomDoctorPassword}`);
    }

    const hashedPassword = randomDoctorPassword ? await bcrypt.hash(randomDoctorPassword, Number(config.bcrypt_salt_rounds)) : undefined;

    const approvedDoctor = await prisma.doctor.update({
        where: {
            id: payload.doctorId,
        },
        data: {
            verificationStatus: normalizedVerificationStatus,
            rejectionReason: verificationStatus === DoctorVerificationStatus.REJECT ? rejectionReason : null,
            reviewedBy: reviewer.userId,
            reviewdAt: new Date(),
            ...(hashedPassword ? { user: { update: { password: hashedPassword } } } : {}),
        },
        include: {
            user: {
                omit: {
                    password: true,
                },
            },
        },
    });


    await sendEmail({
        to: doctor.email,
        subject:
            normalizedVerificationStatus === DoctorVerificationStatus.APPROVED
                ? "Your Healthcare System Doctor Application Has Been Approved"
                : "Update on Your Healthcare System Doctor Application",
        template:
            normalizedVerificationStatus === DoctorVerificationStatus.APPROVED
                ? "doctor-application-approved"
                : "doctor-application-rejected",
        data: {
            doctorName: doctor.name,

            ...(isApproved && randomDoctorPassword
                ? {
                    doctorEmail: doctor.email,
                    temporaryPassword: randomDoctorPassword,
                    loginUrl: process.env.FRONTEND_URL + "/login",
                }
                : {}),

            year: new Date().getFullYear(),

            rejectionReason:
                normalizedVerificationStatus === DoctorVerificationStatus.REJECT
                    ? rejectionReason
                    : undefined,
        },
    });


    return approvedDoctor;
};

const getAllDoctors = async (query: IQuery) => {

    const limit = query.limit ? Number(query.limit) : 10;
    const page = query.page ? Number(query.page) : 1;
    const skip = (page - 1) * limit;
    const sortBy = query.sortBy ? query.sortBy : "createdAt";
    const sortOrder = query.sortOrder ? query.sortOrder : "desc"

    const andConditions: DoctorWhereInput[] = []

    //Searching
    if (query.searchTerm) {
        andConditions.push({
            OR: [
                { name: { contains: query.searchTerm, mode: "insensitive" } },
                { email: { contains: query.searchTerm, mode: "insensitive" } },
                {
                    specialization: {
                        contains: query.searchTerm,
                        mode: "insensitive",
                    },
                },
                {
                    licenseNumber: {
                        contains: query.searchTerm,
                        mode: "insensitive",
                    },
                },
            ],
        });
    }

    //filtering
    if (query.specialization) {
        andConditions.push({
            specialization: { equals: query.specialization, mode: "insensitive" },
        });
    }

    if (query.email) {
        andConditions.push({
            email: { contains: query.email, mode: "insensitive" },
        });
    }

    if (query.licenseNumber) {
        andConditions.push({
            licenseNumber: { equals: query.licenseNumber, mode: "insensitive" },
        });
    }

    if (query.verificationStatus) {
        andConditions.push({
            verificationStatus: query.verificationStatus as DoctorVerificationStatus,
        });
    }

    andConditions.push({ isDeleted: false });

    const allDoctors = await prisma.doctor.findMany({
        where: {
            AND: andConditions.length > 0 ? andConditions : undefined
        },

        take: limit,
        skip: skip,


        orderBy: {
            // sortBy : sortOrder
            [sortBy]: sortOrder
        },

        include: {
            user: {
                omit: {
                    password: true
                }
            },

            // schedules: true,
            // appointments: true
            // prescriptions: true
        }

    });

    const totalDoctorCount = await prisma.doctor.count({
        where: {
            AND: andConditions
        }
    })

    return {
        data: allDoctors,
        meta: {
            page: page,
            limit: limit,
            total: totalDoctorCount,
            totalPages: Math.ceil(totalDoctorCount / limit)
        }
    }
}

// Get single doctor admin & super admin profile
const getSingleDoctorAdminProfile = async (doctorId: string) => {

    const doctor = await prisma.doctor.findUnique({
        where: {
            id: doctorId,
        },
        include: {
            user: {
                omit: {
                    password: true,
                },
            },
        },
    });

    return doctor;

};

const updateMyDoctorProfile = async (payload: IUpdateDoctorPayload, user: RequestUser) => {
    const existingDoctor = await prisma.doctor.findUnique({
        where: {
            userId: user.userId
        }
    })

    if (!existingDoctor) {
        throw new AppError(httpStatus.NOT_FOUND, "Doctor Profile Not Found.")
    }

    const updatedDoctor = await prisma.doctor.update({
        where: {
            id: existingDoctor.id
        },
        data: payload
    })

    return updatedDoctor
}

const getAvailableDoctorByTodaysSchedule = async (query: IQuery) => {

    const limit = query.limit ? Number(query.limit) : 10;
    const page = query.page ? Number(query.page) : 1;
    const skip = (page - 1) * limit;
    const sortBy = query.sortBy ? query.sortBy : "createdAt";
    const sortOrder = query.sortOrder ? query.sortOrder : "desc"

    const now = new Date();
    const startOfToday = startOfDay(now);
    const startOfNextDay = addDays(startOfToday, 1);

    const andConditions: DoctorWhereInput[] = [
        {
            verificationStatus: DoctorVerificationStatus.APPROVED
        },
        {
            isDeleted: false
        },
        {
            schedules: {
                some: {
                    status: ScheduleStatus.PUBLISHED,
                    isDeleted: false,
                    availableSlots: {
                        gt: 0
                    },
                    startDateTime: {
                        gte: startOfToday,
                        lt: startOfNextDay
                    }
                }
            }
        }
    ];

    if (query.searchTerm) {
        andConditions.push({
            OR: [
                { name: { contains: query.searchTerm, mode: "insensitive" } },
                {
                    specialization: {
                        contains: query.searchTerm,
                        mode: "insensitive"
                    }
                }
            ]
        });
    }

    const doctors = await prisma.doctor.findMany({
        where: {
            AND: andConditions
        },
        take: limit,
        skip: skip,
        orderBy: {
            [sortBy]: sortOrder
        },
        include: {
            user: {
                omit: {
                    password: true
                }
            },
            schedules: {
                where: {
                    status: ScheduleStatus.PUBLISHED,
                    isDeleted: false,
                    availableSlots: {
                        gt: 0
                    },
                    startDateTime: {
                        gte: startOfToday,
                        lt: startOfNextDay
                    }
                },
                orderBy: {
                    startDateTime: "asc"
                }
            }
        }
    });

    const totalDoctorCount = await prisma.doctor.count({
        where: {
            AND: andConditions
        }
    });

    return {
        data: doctors,
        meta: {
            page: page,
            limit: limit,
            total: totalDoctorCount,
            totalPages: Math.ceil(totalDoctorCount / limit)
        }
    };

};


// Get all doctors public list
const getAllDoctorsListPublic = async (query: IQuery) => {

    const limit = query.limit ? Number(query.limit) : 10;
    const page = query.page ? Number(query.page) : 1;
    const skip = (page - 1) * limit;
    const sortBy = query.sortBy ? query.sortBy : "createdAt";
    const sortOrder = query.sortOrder ? query.sortOrder : "desc"

    const andConditions: DoctorWhereInput[] = [
        {
            verificationStatus: DoctorVerificationStatus.APPROVED,
        },
        {
            isDeleted: false,
        },
    ];

    if (query.searchTerm) {
        andConditions.push({
            OR: [
                { name: { contains: query.searchTerm, mode: "insensitive" } },
                {
                    specialization: {
                        contains: query.searchTerm,
                        mode: "insensitive",
                    },
                },
            ],
        });
    }

    if (query.specialization) {
        andConditions.push({
            specialization: { contains: query.specialization, mode: "insensitive" },
        });
    }

    const doctors = await prisma.doctor.findMany({
        where: {
            AND: andConditions,
        },
        take: limit,
        skip: skip,
        orderBy: {
            [sortBy]: sortOrder,
        },
        include: {
            user: {
                omit: {
                    password: true,
                },
            },
        },
    });

    const totalDoctorCount = await prisma.doctor.count({
        where: {
            AND: andConditions,
        },
    });

    return {
        data: doctors,
        meta: {
            page: page,
            limit: limit,
            total: totalDoctorCount,
            totalPages: Math.ceil(totalDoctorCount / limit),
        },
    };

};


// Get single doctor public profile
const getSingleDoctorPublicProfile = async (doctorId: string) => {

    const now = new Date();
    const startOfToday = startOfDay(now);
    const startOfNextDay = addDays(startOfToday, 1);

    const doctor = await prisma.doctor.findUnique({
        where: {
            id: doctorId,
        },
        include: {
            user: {
                omit: {
                    password: true,
                },
            },
            schedules: {
                where: {
                    status: ScheduleStatus.PUBLISHED,
                    isDeleted: false,
                    availableSlots: {
                        gt: 0,
                    },
                    startDateTime: {
                        gte: startOfToday,
                        lt: startOfNextDay,
                    },
                },
                orderBy: {
                    startDateTime: "asc",
                },
            },
        },
    });

    if (!doctor || doctor.isDeleted || doctor.verificationStatus !== DoctorVerificationStatus.APPROVED) {
        throw new AppError(httpStatus.NOT_FOUND, "Doctor Not Found..!")
    }

    return doctor;

};


export const DoctorServices = {
    applyingAsDoctor,
    verifiDoctorEmail,
    approvedDoctor,
    getAllDoctors,
    getSingleDoctorAdminProfile,
    updateMyDoctorProfile,
    getAvailableDoctorByTodaysSchedule,
    getSingleDoctorPublicProfile,
    getAllDoctorsListPublic
}